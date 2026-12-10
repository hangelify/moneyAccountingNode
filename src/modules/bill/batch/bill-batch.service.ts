import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EntityManager, LockMode } from '@mikro-orm/core';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { ThrottlerException } from '@nestjs/throttler';
import { Bill } from '../../../entities/bill.entity';
import { BillBatch } from '../../../entities/bill-batch.entity';
import { BillBatchItem } from '../../../entities/bill-batch-item.entity';
import { Household } from '../../../entities/household.entity';
import { User } from '../../../entities/user.entity';
import { BillStatus } from '../../../types/bill-status.enum';
import { BillBatchItemStatus } from '../../../types/bill-batch-item-status.enum';
import { BatchItemBillStatus } from '../../../types/batch-item-bill-status.enum';
import { BillParseErrorCode } from '../../../types/bill-parse-error.enum';
import { BillCrudService } from '../bill-crud.service';
import { BillDuplicatesService } from '../bill-duplicates.service';
import { STORAGE_SERVICE } from '../../storage';
import type { ImageMediaType, StorageService } from '../../storage';
import { AiUserQuota } from '../../ai-gateway';
import { AiGatewayService } from '../../ai-gateway';
import { AI_USAGE_LIMITS } from '../../ai-gateway';
import type { AiUsageLimits } from '../../ai-gateway';
import { BILL_BATCH_ENV, BILL_PHOTO_QUEUE } from './bill-batch.env';
import type { BillBatchEnv } from './bill-batch.env';
import { BillEventsPublisher } from './bill-events.publisher';
import { BillBatchResponseDto } from './dto/bill-batch-response.dto';

export const QUEUE_FAILED_MESSAGE =
  'The photo could not be queued; retry later';
export const PROCESSING_FAILED_MESSAGE = 'Processing failed; retry later';

/** An unfinished item untouched this long, without a live job, is stuck. */
const STALE_ITEM_MS = 15 * 60_000;
const SWEEP_BATCH_SIZE = 200;
/** BullMQ states in which the item's job will still run. */
const LIVE_JOB_STATES = new Set([
  'waiting',
  'active',
  'delayed',
  'prioritized',
  'waiting-children',
]);

/**
 * A photo that occurs again in the same upload waits this long, so the
 * first copy has made its draft and the repeat finds it (the `existing` path
 * of BillPhotoIngestService) instead of paying for a second AI call.
 */
export const DUPLICATE_PHOTO_DELAY_MS = 30_000;
const JOB_RETENTION_SEC = 86_400;
const BACKOFF_MS = 5_000;
const BILL_STATUS_OF: Record<BillStatus, BatchItemBillStatus> = {
  [BillStatus.DRAFT]: BatchItemBillStatus.DRAFT,
  [BillStatus.CONFIRMED]: BatchItemBillStatus.CONFIRMED,
  [BillStatus.DUPLICATE]: BatchItemBillStatus.DUPLICATE,
  [BillStatus.FAILED]: BatchItemBillStatus.FAILED,
};

const UNFINISHED = [BillBatchItemStatus.QUEUED, BillBatchItemStatus.PROCESSING];

export interface BillPhotoJob {
  itemId: string;
}

/** Item counts of a batch whose items are all done or failed. */
export interface BatchCompletion {
  total: number;
  done: number;
  failed: number;
}

/** What the worker needs of an item and its batch. */
export interface BillPhotoJobItem {
  id: string;
  batchId: string;
  position: number;
  status: BillBatchItemStatus;
  imageKey: string;
  imageSha256: string;
  householdId: string;
  /** Null once the uploader's account is deleted. */
  createdById: string | null;
}

/** The daily AI quota cannot cover the batch; the controller sets Retry-After. */
export class BillQuotaExceededException extends ThrottlerException {
  constructor(
    limit: number,
    readonly retryAfterSec: number,
  ) {
    // Same text as UserThrottlerGuard.
    super(
      `AI request limit reached: ${limit} per 24 hours. Try again in ${retryAfterSec} s.`,
    );
  }
}

/** Stores photo batches, queues their items and tracks item states. */
@Injectable()
export class BillBatchService {
  private readonly log = new Logger(BillBatchService.name);

  constructor(
    private readonly em: EntityManager,
    private readonly crud: BillCrudService,
    private readonly duplicates: BillDuplicatesService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly quota: AiUserQuota,
    private readonly gateway: AiGatewayService,
    @Inject(AI_USAGE_LIMITS) private readonly limits: AiUsageLimits,
    @InjectQueue(BILL_PHOTO_QUEUE) private readonly queue: Queue<BillPhotoJob>,
    private readonly events: BillEventsPublisher,
    @Inject(BILL_BATCH_ENV) private readonly env: BillBatchEnv,
  ) {}

  async createBatch(args: {
    householdId: string;
    userId: string;
    images: { buffer: Buffer; mediaType: ImageMediaType; sha256: string }[];
  }): Promise<BillBatchResponseDto> {
    const { householdId, userId, images } = args;
    if (images.length === 0) {
      throw new BadRequestException('At least one image is required');
    }
    // UserThrottlerGuard already counted the request as the first photo.
    await this.assertQuota(userId, images.length - 1);

    const stored: { key: string; sha256: string }[] = [];
    for (const image of images) {
      const { key } = await this.storage.put(
        image.buffer,
        image.mediaType,
        householdId,
      );
      stored.push({ key, sha256: image.sha256 });
    }

    const { batch, items } = await this.em
      .fork()
      .transactional((em) =>
        Promise.resolve(this.insertBatch(em, householdId, userId, stored)),
      );
    await this.enqueue(householdId, batch.id, items);
    return this.getBatch(householdId, batch.id);
  }

  async getBatch(
    householdId: string,
    batchId: string,
  ): Promise<BillBatchResponseDto> {
    const batch = await this.em.fork().findOne(
      BillBatch,
      { id: batchId, household: householdId },
      {
        populate: ['items.bill', 'items.bill.market'],
        orderBy: { items: { position: 'asc' } },
      },
    );
    if (!batch) {
      throw new NotFoundException(`Bill batch with ID ${batchId} not found`);
    }
    const items = await Promise.all(
      batch.items.getItems().map(async (item) => ({
        id: item.id,
        position: item.position,
        status: item.status,
        bill_id: item.bill?.id ?? null,
        ...(await this.billStateOf(householdId, item.bill ?? null)),
        parse_error_code: item.bill?.parse_error_code ?? null,
        parse_error_message: item.bill?.parse_error_message ?? null,
      })),
    );
    return {
      batch_id: batch.id,
      created_at: batch.created_at.toISOString(),
      total: batch.total,
      completed: items.every((i) => !UNFINISHED.includes(i.status)),
      items,
    };
  }

  /**
   * What became of an item's bill. A live draft is checked against the
   * household's confirmed bills on every read, so the answer follows later
   * confirms and dismissals; nothing is stored.
   */
  async billStateOf(
    householdId: string,
    bill: Bill | null,
  ): Promise<{
    bill_status: BatchItemBillStatus | null;
    possible_duplicate: boolean;
  }> {
    if (!bill) return { bill_status: null, possible_duplicate: false };
    if (bill.deleted_at) {
      return {
        bill_status: BatchItemBillStatus.DISCARDED,
        possible_duplicate: false,
      };
    }
    const status = BILL_STATUS_OF[bill.status];
    const possible_duplicate =
      bill.status === BillStatus.DRAFT &&
      (await this.duplicates.candidatesForBill(householdId, bill, { limit: 1 }))
        .length > 0;
    return { bill_status: status, possible_duplicate };
  }

  /**
   * Whether a fresh draft may be a confirmed bill again, for `item.done`.
   * False when the bill is gone; never throws.
   */
  async possibleDuplicateOf(
    householdId: string,
    billId: string,
  ): Promise<boolean> {
    try {
      const bill = await this.em
        .fork()
        .findOne(
          Bill,
          { id: billId, household: householdId },
          { populate: ['market'] },
        );
      return (await this.billStateOf(householdId, bill)).possible_duplicate;
    } catch (err) {
      // The item is already done: its events must still go out.
      this.log.error(
        `Checking bill ${billId} for possible duplicates failed`,
        err instanceof Error ? err.stack : String(err),
      );
      return false;
    }
  }

  /** Parses a failed bill's photo again in a new one-item batch. */
  async retry(
    householdId: string,
    userId: string,
    billId: string,
  ): Promise<BillBatchResponseDto> {
    // Checked before the quota so a refused retry costs nothing.
    this.assertRetriable(
      await this.em
        .fork()
        .findOne(Bill, { id: billId, household: householdId }),
      billId,
    );
    // UserThrottlerGuard on the route already counted the one photo.
    await this.assertQuota(userId, 0);

    const { batch, items } = await this.em.fork().transactional(async (em) => {
      const bill = this.assertRetriable(
        await em.findOne(
          Bill,
          { id: billId, household: householdId },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
        ),
        billId,
      );
      // Deleted now, so deleting it while the retry runs is a 404.
      bill.deleted_at = new Date();
      return this.insertBatch(em, householdId, userId, [
        { key: bill.image_key!, sha256: bill.image_sha256! },
      ]);
    });
    await this.enqueue(householdId, batch.id, items);
    return this.getBatch(householdId, batch.id);
  }

  async findItemForJob(itemId: string): Promise<BillPhotoJobItem | null> {
    const item = await this.em
      .fork()
      .findOne(BillBatchItem, itemId, { populate: ['batch'] });
    if (!item) return null;
    return {
      id: item.id,
      batchId: item.batch.id,
      position: item.position,
      status: item.status,
      imageKey: item.image_key,
      imageSha256: item.image_sha256,
      householdId: item.batch.household.id,
      createdById: item.batch.created_by?.id ?? null,
    };
  }

  async markItemProcessing(itemId: string): Promise<{ changed: boolean }> {
    return this.moveUnfinished(itemId, BillBatchItemStatus.PROCESSING);
  }

  /** Back to queued, e.g. when a job is delayed by a rate limit. */
  async markItemQueued(itemId: string): Promise<{ changed: boolean }> {
    return this.moveUnfinished(itemId, BillBatchItemStatus.QUEUED);
  }

  /**
   * `completion` is set only by the call that finished the batch's last item,
   * so `batch.completed` can be published exactly once.
   */
  async markItemDone(
    itemId: string,
    billId: string,
  ): Promise<{ changed: boolean; completion: BatchCompletion | null }> {
    return this.em.fork().transactional(async (em) => {
      const item = await this.lockItem(em, itemId);
      if (!item || !UNFINISHED.includes(item.status)) {
        return { changed: false, completion: null };
      }
      item.status = BillBatchItemStatus.DONE;
      item.bill = em.getReference(Bill, billId);
      item.updated_at = new Date();
      return { changed: true, completion: await this.completionIn(em, item) };
    });
  }

  /**
   * Fails the item and, unless `billId` is given, creates its failed bill in
   * the same transaction, so a re-run after a crash finds the item finished.
   * `completion` as in markItemDone.
   */
  async markItemFailed(
    itemId: string,
    args: {
      code: BillParseErrorCode;
      message: string;
      aiRequestId?: string | null;
      billId?: string;
    },
  ): Promise<{
    changed: boolean;
    billId: string | null;
    completion: BatchCompletion | null;
  }> {
    return this.em.fork().transactional(async (em) => {
      const item = await this.lockItem(em, itemId);
      if (!item) return { changed: false, billId: null, completion: null };
      if (!UNFINISHED.includes(item.status)) {
        return {
          changed: false,
          billId: item.bill?.id ?? null,
          completion: null,
        };
      }
      let billId = args.billId;
      if (!billId) {
        const batch = await em.findOneOrFail(BillBatch, item.batch.id);
        const bill = this.crud.createFailedBill(em, {
          householdId: batch.household.id,
          userId: batch.created_by?.id ?? null,
          imageKey: item.image_key,
          imageSha256: item.image_sha256,
          code: args.code,
          message: args.message,
          aiRequestId: args.aiRequestId,
        });
        // The id is generated by the database.
        await em.flush();
        billId = bill.id;
      }
      item.status = BillBatchItemStatus.FAILED;
      item.bill = em.getReference(Bill, billId);
      item.updated_at = new Date();
      return {
        changed: true,
        billId,
        completion: await this.completionIn(em, item),
      };
    });
  }

  /**
   * Locks the item's batch row, then the item. Every call that finishes an
   * item takes the batch lock first, so they run one after another and only
   * the last one sees the batch complete.
   */
  private async lockItem(
    em: EntityManager,
    itemId: string,
  ): Promise<BillBatchItem | null> {
    const found = await em.findOne(BillBatchItem, itemId);
    if (!found) return null;
    await em.findOneOrFail(BillBatch, found.batch.id, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
    });
    // Read again under the lock: another call may have just finished it.
    return em.findOne(BillBatchItem, itemId, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
      refresh: true,
    });
  }

  /** Item counts once every item is done or failed; null while any runs. */
  private async completionIn(
    em: EntityManager,
    item: BillBatchItem,
  ): Promise<BatchCompletion | null> {
    await em.flush();
    const items = await em.find(
      BillBatchItem,
      { batch: item.batch.id },
      { refresh: true },
    );
    if (items.some((i) => UNFINISHED.includes(i.status))) return null;
    const count = (s: BillBatchItemStatus) =>
      items.filter((i) => i.status === s).length;
    return {
      total: items.length,
      done: count(BillBatchItemStatus.DONE),
      failed: count(BillBatchItemStatus.FAILED),
    };
  }

  /**
   * The budget is checked first and reserveDaily is all or nothing, so a
   * refused batch costs none of the daily quota.
   */
  private async assertQuota(userId: string, extra: number): Promise<void> {
    await this.gateway.assertWithinBudget(userId);
    const daily = await this.quota.reserveDaily(userId, extra);
    if (!daily.allowed) {
      throw new BillQuotaExceededException(
        this.limits.userPerDay,
        daily.retryAfterSec,
      );
    }
  }

  private assertRetriable(bill: Bill | null, billId: string): Bill {
    if (!bill) throw new NotFoundException(`Bill with ID ${billId} not found`);
    if (
      bill.deleted_at ||
      bill.status !== BillStatus.FAILED ||
      !bill.image_key ||
      !bill.image_sha256
    ) {
      throw new ConflictException(
        'Only a failed bill with a stored photo can be retried',
      );
    }
    return bill;
  }

  private insertBatch(
    em: EntityManager,
    householdId: string,
    userId: string,
    photos: { key: string; sha256: string }[],
  ): { batch: BillBatch; items: BillBatchItem[] } {
    const now = new Date();
    const batch = new BillBatch();
    batch.household = em.getReference(Household, householdId);
    batch.created_by = em.getReference(User, userId);
    batch.total = photos.length;
    batch.created_at = now;
    em.persist(batch);
    const items = photos.map((photo, position) => {
      const item = new BillBatchItem();
      item.batch = batch;
      item.position = position;
      item.image_key = photo.key;
      item.image_sha256 = photo.sha256;
      item.status = BillBatchItemStatus.QUEUED;
      item.updated_at = now;
      em.persist(item);
      return item;
    });
    return { batch, items };
  }

  private async enqueue(
    householdId: string,
    batchId: string,
    items: BillBatchItem[],
  ): Promise<void> {
    const seen = new Set<string>();
    const repeated = items.map((item) => {
      const again = seen.has(item.image_sha256);
      seen.add(item.image_sha256);
      return again;
    });
    try {
      await this.queue.addBulk(
        items.map((item, i) => ({
          name: BILL_PHOTO_QUEUE,
          data: { itemId: item.id },
          opts: {
            jobId: item.id,
            ...(repeated[i] ? { delay: DUPLICATE_PHOTO_DELAY_MS } : {}),
            attempts: this.env.attempts,
            backoff: { type: 'exponential', delay: BACKOFF_MS },
            removeOnComplete: { age: JOB_RETENTION_SEC },
            removeOnFail: { age: JOB_RETENTION_SEC },
          },
        })),
      );
    } catch (err) {
      this.log.error(
        `Could not queue batch ${batchId}: ${(err as Error).message}`,
      );
      // Otherwise the items would stay queued forever.
      await this.failUnqueued(householdId, batchId, items);
    }
  }

  private async failUnqueued(
    householdId: string,
    batchId: string,
    items: BillBatchItem[],
  ): Promise<void> {
    const createdById = items[0]?.batch.created_by?.id ?? null;
    for (const item of items) {
      await this.failAndAnnounce(
        {
          id: item.id,
          position: item.position,
          batchId,
          householdId,
          createdById,
        },
        QUEUE_FAILED_MESSAGE,
      );
    }
  }

  /**
   * Fails items left `queued`/`processing` whose job will never run: the
   * worker's last DB write failed, or the process stopped between the batch
   * commit and queueing its jobs. An item counts as stuck once untouched for
   * STALE_ITEM_MS and its job (id = item id) is missing or finished. Safe to
   * run on several instances: markItemFailed changes an item once.
   * Returns the number of items it failed.
   */
  async sweepStaleItems(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - STALE_ITEM_MS);
    const stale = await this.em.fork().find(
      BillBatchItem,
      { status: { $in: UNFINISHED }, updated_at: { $lt: cutoff } },
      {
        populate: ['batch'],
        orderBy: { updated_at: 'asc' },
        limit: SWEEP_BATCH_SIZE,
      },
    );
    let failed = 0;
    for (const item of stale) {
      const job = await this.queue.getJob(item.id);
      if (job && LIVE_JOB_STATES.has(await job.getState())) continue;
      const changed = await this.failAndAnnounce(
        {
          id: item.id,
          position: item.position,
          batchId: item.batch.id,
          householdId: item.batch.household.id,
          createdById: item.batch.created_by?.id ?? null,
        },
        PROCESSING_FAILED_MESSAGE,
      );
      if (changed) failed++;
    }
    return failed;
  }

  /**
   * Fails one unfinished item with an `ai_failed` bill and publishes
   * `item.failed`, then `batch.completed` if it was the batch's last item.
   */
  private async failAndAnnounce(
    item: {
      id: string;
      position: number;
      batchId: string;
      householdId: string;
      createdById: string | null;
    },
    message: string,
  ): Promise<boolean> {
    const res = await this.markItemFailed(item.id, {
      code: BillParseErrorCode.AI_FAILED,
      message,
    });
    if (!res.changed) return false;
    await this.events.publish(item.householdId, {
      type: 'item.failed',
      data: {
        batch_id: item.batchId,
        item_id: item.id,
        position: item.position,
        status: BillBatchItemStatus.FAILED,
        created_by_user_id: item.createdById,
        bill_id: res.billId!,
        bill_status: BatchItemBillStatus.FAILED,
        parse_error_code: BillParseErrorCode.AI_FAILED,
        parse_error_message: message,
      },
    });
    if (res.completion) {
      await this.events.publish(item.householdId, {
        type: 'batch.completed',
        data: {
          batch_id: item.batchId,
          ...res.completion,
          created_by_user_id: item.createdById,
        },
      });
    }
    return true;
  }

  private async moveUnfinished(
    itemId: string,
    status: BillBatchItemStatus,
  ): Promise<{ changed: boolean }> {
    const n = await this.em
      .fork()
      .nativeUpdate(
        BillBatchItem,
        { id: itemId, status: { $in: UNFINISHED } },
        { status, updated_at: new Date() },
      );
    return { changed: n > 0 };
  }
}
