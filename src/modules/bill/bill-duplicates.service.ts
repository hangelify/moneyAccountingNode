import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EntityManager, LockMode } from '@mikro-orm/core';
import { withRetries } from '../../common/utils/deadlock';
import { Bill } from '../../entities/bill.entity';
import { BillStatus } from '../../types/bill-status.enum';
import { BillSource } from '../../types/bill-source.enum';
import {
  type BankHit,
  type BankPair,
  findBankBills,
  findBankPairs,
  findReceipts,
  lockWithBankBills,
} from './bank-pairs';
import { dismissPairs, isNotDismissed } from './bill-dismissals';
import {
  betterMatch,
  mergeCandidates,
  rankCandidates,
  type CandidateRow,
  type DuplicateProbe,
  type RankedCandidate,
} from './bill-duplicates';
import {
  CANDIDATE_SELECT,
  type RawCandidate,
  runSql,
  toCandidateRow,
} from './candidate-rows';
import {
  DuplicateSuggestionsResponseDto,
  PossibleDuplicateDto,
  type ReplacedBillDto,
  type DuplicatePairDto,
} from './dto/bill-duplicates.dto';

const MAX_SUGGESTIONS = 100;
const MATCH_ORDER = { fiscal: 0, strong: 1, weak: 2 } as const;

const toPossibleDuplicate = (row: CandidateRow): PossibleDuplicateDto => ({
  id: row.id,
  bill_date: row.bill_date,
  total_amount: row.amount,
  currency: row.currency,
  market_name: row.market_name,
  created_by_name: row.created_by_name,
  source: row.source,
});

const toRanked = ({ row, match }: BankHit): RankedCandidate => ({
  row,
  match: match.level,
  reasons: match.reasons,
  distance: match.day_distance,
});

@Injectable()
export class BillDuplicatesService {
  private readonly log = new Logger(BillDuplicatesService.name);

  constructor(private readonly em: EntityManager) {}

  /**
   * Live confirmed bills of the household that may be the same purchase as
   * `probe`. Pairs the user dismissed are left out when `excludeBillId` names
   * the bill being looked at. `fiscalOnly` keeps receipt identity matches
   * only, for probes whose date or total is not reliable. Otherwise the
   * operations of bank expenses are compared too (HAN-83); `isBankExpense`:
   * the excluded bill is one, and its operation is compared with the others.
   * `receiptsOnly` leaves bank expenses out. `em`: to read in its transaction.
   */
  async findCandidates(
    householdId: string,
    probe: DuplicateProbe,
    opts: {
      excludeBillId?: string;
      dateToleranceDays?: number;
      limit?: number;
      fiscalOnly?: boolean;
      isBankExpense?: boolean;
      receiptsOnly?: boolean;
      em?: EntityManager;
    } = {},
  ): Promise<PossibleDuplicateDto[]> {
    const dateToleranceDays = opts.dateToleranceDays ?? 0;
    const limit = opts.limit ?? 5;
    const fiscalOnly = opts.fiscalOnly ?? false;
    const em = opts.em ?? this.em;
    // Same normalization as the ranking: trimmed, case-insensitive.
    const register = probe.fiscal_register_id ?? '';
    const receipt = probe.fiscal_receipt_number ?? '';
    if (fiscalOnly && (!register.trim() || !receipt.trim())) return [];
    // Stored amounts have cents; compare like with like.
    const amount = Math.round(probe.amount * 100) / 100;
    const ranked = { ...probe, amount };

    const params: unknown[] = [householdId];
    let exclude = '';
    if (opts.excludeBillId) {
      exclude = `AND b.id <> ?
          AND ${isNotDismissed('?::uuid', 'b.id')}`;
      params.push(opts.excludeBillId, opts.excludeBillId, opts.excludeBillId);
    }
    params.push(register, receipt, register, receipt);
    let weak = '';
    if (!fiscalOnly) {
      weak = `OR (b.amount = ?
              AND b.currency::text IS NOT DISTINCT FROM ?::text
              AND b.bill_date BETWEEN ?::date - ?::int AND ?::date + ?::int)`;
      params.push(
        amount,
        probe.currency,
        probe.bill_date,
        dateToleranceDays,
        probe.bill_date,
        dateToleranceDays,
      );
    }

    const raw = await runSql<RawCandidate>(
      em,
      `${CANDIDATE_SELECT}
        WHERE b.household_id = ?
          AND b.status = 'confirmed'
          AND b.deleted_at IS NULL
          ${opts.receiptsOnly ? `AND b.source <> 'bank'` : ''}
          ${exclude}
          AND (
            (nullif(trim(?), '') IS NOT NULL
              AND nullif(trim(?), '') IS NOT NULL
              AND lower(trim(b.fiscal_register_id)) = lower(trim(?))
              AND lower(trim(b.fiscal_receipt_number)) = lower(trim(?)))
            ${weak}
          )`,
      params,
    );
    const ordinary = rankCandidates(ranked, raw.map(toCandidateRow), {
      dateToleranceDays,
      limit: raw.length,
      fiscalOnly,
    });
    const bank =
      fiscalOnly || opts.receiptsOnly
        ? []
        : await this.findBankHits(em, householdId, ranked, opts);
    return mergeCandidates(ordinary, bank.map(toRanked), limit).map(
      ({ row, match, reasons }) => ({
        ...toPossibleDuplicate(row),
        match,
        reasons,
      }),
    );
  }

  /** The other side of a bank operation, whichever side the probe is. */
  private async findBankHits(
    em: EntityManager,
    householdId: string,
    probe: DuplicateProbe,
    opts: { excludeBillId?: string; isBankExpense?: boolean },
  ): Promise<BankHit[]> {
    // An operation always has a currency.
    if (probe.currency === null) return [];
    return opts.isBankExpense && opts.excludeBillId
      ? findReceipts(em, householdId, opts.excludeBillId)
      : findBankBills(em, householdId, probe, opts.excludeBillId);
  }

  /**
   * Pairs of live confirmed bills that look like the same purchase and were
   * not dismissed. SQL only prefilters (a superset of what the ranker
   * accepts); the ranker decides and rates each pair. Two equi-joins (same
   * amount, currency and day; same receipt) keep it from comparing every pair.
   * The operations of bank expenses are compared apart (HAN-83).
   */
  async suggestions(
    householdId: string,
    query: { date_from?: string; date_to?: string },
  ): Promise<DuplicateSuggestionsResponseDto> {
    if (query.date_from && query.date_to && query.date_from > query.date_to) {
      throw new BadRequestException('date_from must not be later than date_to');
    }
    const conn = this.em.getConnection();
    // The range applies to both bills of a pair, so both come from `live`.
    let range = '';
    const rangeParams: string[] = [];
    if (query.date_from) {
      range += ' AND bill_date >= ?';
      rangeParams.push(query.date_from);
    }
    if (query.date_to) {
      range += ' AND bill_date <= ?';
      rangeParams.push(query.date_to);
    }
    const ordinary = (await conn.execute(
      `WITH live AS (
         SELECT id, amount, currency::text AS currency, bill_date,
                nullif(lower(trim(fiscal_register_id)), '') AS register,
                nullif(lower(trim(fiscal_receipt_number)), '') AS receipt
           FROM bills
          WHERE household_id = ?
            AND status = 'confirmed' AND deleted_at IS NULL${range}
       ), candidate AS (
         SELECT a.id AS a_id, b.id AS b_id
           FROM live a
           JOIN live b ON a.amount = b.amount AND a.bill_date = b.bill_date
            AND a.currency IS NOT DISTINCT FROM b.currency AND a.id < b.id
         UNION
         SELECT a.id, b.id
           FROM live a
           JOIN live b ON a.register = b.register AND a.receipt = b.receipt
            AND a.id < b.id
       )
       SELECT c.a_id, c.b_id
         FROM candidate c
        WHERE ${isNotDismissed('c.a_id', 'c.b_id')}`,
      [householdId, ...rangeParams],
    )) as PairIds[];
    const bank = new Map(
      (await findBankPairs(this.em, householdId, query)).map((pair) => {
        const ids = idsOf(pair);
        return [keyOf(ids), { ...ids, match: pair.match }] as const;
      }),
    );
    // Those found both ways are listed once.
    const pairs = [
      ...ordinary.filter((pair) => !bank.has(keyOf(pair))),
      ...bank.values(),
    ];
    if (pairs.length === 0) return { pairs: [] };

    const ids = [...new Set(pairs.flatMap((p) => [p.a_id, p.b_id]))];
    const raw = (await conn.execute(
      `${CANDIDATE_SELECT} WHERE b.id = ANY(?::uuid[])`,
      [`{${ids.join(',')}}`],
    )) as RawCandidate[];
    const byId = new Map(raw.map((r) => [r.id, toCandidateRow(r)]));

    const ranked: DuplicatePairDto[] = [];
    for (const pair of pairs) {
      const { a_id, b_id } = pair;
      const a = byId.get(a_id);
      const b = byId.get(b_id);
      if (!a || !b) continue;
      const [hit] = rankCandidates(a, [b], { dateToleranceDays: 0, limit: 1 });
      const operation = bank.get(keyOf(pair))?.match;
      const match = betterMatch(hit?.match, operation?.level);
      if (!match) continue;
      ranked.push({
        bill: toPossibleDuplicate(a),
        other: toPossibleDuplicate(b),
        match,
        reasons: operation?.reasons ?? hit?.reasons ?? [],
      });
    }
    ranked.sort(
      (x, y) =>
        MATCH_ORDER[x.match] - MATCH_ORDER[y.match] ||
        newest(y).localeCompare(newest(x)) ||
        x.bill.id.localeCompare(y.bill.id) ||
        x.other.id.localeCompare(y.other.id),
    );
    return { pairs: ranked.slice(0, MAX_SUGGESTIONS) };
  }

  /** Keeps both bills: the pair stops being suggested. Idempotent. */
  async dismiss(
    id: string,
    householdId: string,
    userId: string,
    otherBillId: string,
  ): Promise<void> {
    if (otherBillId === id) {
      throw new BadRequestException(
        'A bill cannot be dismissed against itself',
      );
    }
    const conn = this.em.getConnection();
    const found = (await conn.execute(
      `SELECT id FROM bills
        WHERE id IN (?, ?) AND household_id = ? AND deleted_at IS NULL`,
      [id, otherBillId, householdId],
    )) as { id: string }[];
    for (const billId of [id, otherBillId]) {
      if (!found.some((r) => r.id === billId)) {
        throw new NotFoundException(`Bill with ID ${billId} not found`);
      }
    }
    await dismissPairs(this.em, { householdId, userId }, [[id, otherBillId]]);
  }

  /** The bill a duplicate was marked as a copy of, without a match rating. */
  async originalOf(
    householdId: string,
    duplicateOfId: string,
  ): Promise<PossibleDuplicateDto> {
    const [row] = await runSql<RawCandidate>(
      this.em,
      `${CANDIDATE_SELECT} WHERE b.id = ? AND b.household_id = ?`,
      [duplicateOfId, householdId],
    );
    if (!row) {
      throw new NotFoundException(`Bill with ID ${duplicateOfId} not found`);
    }
    return toPossibleDuplicate(toCandidateRow(row));
  }

  /**
   * Marks a confirmed bill as a duplicate of another bill. Both rows are
   * locked in id order, which stops two opposite marks from deadlocking.
   * A confirm that links can still deadlock with a mark; Postgres aborts one.
   */
  async markDuplicate(
    id: string,
    householdId: string,
    duplicateOfId: string,
  ): Promise<void> {
    await this.em.transactional(async (em) => {
      const locked = await em.find(
        Bill,
        {
          id: { $in: [id, duplicateOfId] },
          household: { id: householdId },
          deleted_at: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' } },
      );
      const bill = locked.find((b) => b.id === id);
      if (!bill) throw new NotFoundException(`Bill with ID ${id} not found`);
      if (bill.status !== BillStatus.CONFIRMED) {
        throw new ConflictException(
          bill.status === BillStatus.DUPLICATE
            ? `Bill with ID ${id} is already a duplicate; unmark it first`
            : `Bill with ID ${id} is not confirmed`,
        );
      }
      await this.linkAsDuplicate(em, bill, duplicateOfId, householdId);
      await em.flush();
    });
  }

  /**
   * Counts a duplicate again. A bank expense taken off a photo is refused as
   * its purchase by that, so the pair is not suggested any more (HAN-83);
   * whether the photo replaced it by itself or by hand is not known here.
   */
  async unmarkDuplicate(
    id: string,
    householdId: string,
    userId: string,
  ): Promise<void> {
    await withRetries(() =>
      this.em.fork().transactional(async (em) => {
        // The original first, as its delete locks them. What the bills are is
        // read after the lock, which does not see what it waited for.
        await runSql(
          em,
          `select id from bills
            where household_id = ? and deleted_at is null
              and (id = ? or id = (select duplicate_of_id from bills where id = ?))
            order by duplicate_of_id is not null, id
              for update`,
          [householdId, id, id],
        );
        const bill = await em.findOne(
          Bill,
          { id, household: { id: householdId }, deleted_at: null },
          { populate: ['duplicate_of'] },
        );
        if (!bill) throw new NotFoundException(`Bill with ID ${id} not found`);
        const original = bill.duplicate_of;
        if (bill.status !== BillStatus.DUPLICATE || !original) {
          throw new BadRequestException(
            `Bill with ID ${id} is not a duplicate`,
          );
        }
        bill.status = BillStatus.CONFIRMED;
        bill.duplicate_of = null;
        await em.flush();
        if (
          bill.source === BillSource.BANK &&
          original.source === BillSource.PHOTO
        ) {
          await dismissPairs(em, { householdId, userId }, [[id, original.id]]);
        }
      }),
    );
  }

  /**
   * Locks by id the bills of `ids` and, with `purchase`, the bank expenses
   * that may be it; returns the locked ones. The household is locked already.
   */
  lockForConfirm(
    em: EntityManager,
    householdId: string,
    ids: string[],
    purchase?: { amount: number; bill_date: string },
  ): Promise<Set<string>> {
    return lockWithBankBills(em, householdId, ids, purchase);
  }

  /**
   * Makes the sure bank expense of a flushed, confirmed photo bill its
   * duplicate; the caller flushes. Any doubt leaves both for the user: an
   * expense edited by hand or with a duplicate, or another counted receipt
   * that looks the same and may be the one of this expense. Only `locked`
   * expenses are taken: another one has just been changed by somebody.
   */
  async replaceSureBankBill(
    em: EntityManager,
    bill: Bill,
    householdId: string,
    locked: ReadonlySet<string>,
  ): Promise<void> {
    const probe = this.probeOf(bill);
    if (probe.currency === null) return;
    const receipts = await this.findCandidates(householdId, probe, {
      excludeBillId: bill.id,
      receiptsOnly: true,
      em,
    });
    if (receipts.some(({ match }) => match !== 'weak')) return;

    const hits = await findBankBills(em, householdId, probe, bill.id);
    const sure = hits.find(
      ({ row, match, untouched }) =>
        match.level === 'strong' && untouched && locked.has(row.id),
    );
    if (!sure) return;
    const expense = await em.findOneOrFail(Bill, sure.row.id);
    await this.linkAsDuplicate(em, expense, bill.id, householdId);
  }

  /**
   * Makes the bank expense the user named a duplicate of the flushed,
   * confirmed bill, whatever its sum, day and shop; the caller flushes.
   */
  async replaceBankBill(
    em: EntityManager,
    bill: Bill,
    bankBillId: string,
    householdId: string,
  ): Promise<void> {
    const expense = await em.findOne(
      Bill,
      { id: bankBillId, household: { id: householdId }, deleted_at: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    );
    if (!expense) {
      throw new NotFoundException(`Bill with ID ${bankBillId} not found`);
    }
    if (
      expense.source !== BillSource.BANK ||
      expense.status !== BillStatus.CONFIRMED
    ) {
      throw new BadRequestException(
        `Bill with ID ${bankBillId} is not a confirmed bank expense`,
      );
    }
    await this.linkAsDuplicate(em, expense, bill.id, householdId);
  }

  /**
   * The live bank expense marked as a duplicate of the bill, in the order of
   * `readBillBankTransaction`. Null for a bill that is not a counted receipt.
   */
  async replacedBy(
    householdId: string,
    bill: Bill,
  ): Promise<ReplacedBillDto | null> {
    if (
      bill.source === BillSource.BANK ||
      bill.status !== BillStatus.CONFIRMED
    ) {
      return null;
    }
    const [row] = await runSql<RawCandidate>(
      this.em,
      `${CANDIDATE_SELECT}
         LEFT JOIN bank_transactions t
           ON t.bill_id = b.id AND t.status IN ('created', 'linked')
        WHERE b.duplicate_of_id = ? AND b.household_id = ?
          AND b.source = 'bank' AND b.status = 'duplicate'
          AND b.deleted_at IS NULL
        ORDER BY t.id IS NULL, (t.household_id = b.household_id) DESC,
                 t.operation_date, t.row_index, t.id
        LIMIT 1`,
      [bill.id, householdId],
    );
    return row ? toPossibleDuplicate(toCandidateRow(row)) : null;
  }

  /**
   * After an original is soft-deleted, the oldest live duplicate becomes the
   * confirmed original and every other duplicate (deleted ones included, so
   * no chain can form) points at it. Runs inside the caller's transaction.
   */
  async promoteAfterDelete(
    em: EntityManager,
    originalId: string,
  ): Promise<void> {
    const live = await em.find(
      Bill,
      { duplicate_of: originalId, deleted_at: null },
      {
        lockMode: LockMode.PESSIMISTIC_WRITE,
        orderBy: { created_at: 'asc', id: 'asc' },
      },
    );
    const [promoted] = live;
    if (!promoted) return;
    promoted.status = BillStatus.CONFIRMED;
    promoted.duplicate_of = null;
    await em.flush();
    await em.nativeUpdate(
      Bill,
      { duplicate_of: originalId },
      { duplicate_of: promoted.id, updated_at: new Date() },
    );
  }

  /**
   * Makes `bill` a duplicate of `duplicateOfId`, or of that bill's original
   * when it is a duplicate itself, so a duplicate never points at a
   * duplicate. Runs inside the caller's transaction; the caller flushes.
   */
  async linkAsDuplicate(
    em: EntityManager,
    bill: Bill,
    duplicateOfId: string,
    householdId: string,
  ): Promise<void> {
    // A bill without an id would turn the re-point below into an unscoped update.
    if (!bill.id) throw new Error('linkAsDuplicate needs a flushed bill');
    if (duplicateOfId === bill.id) {
      throw new BadRequestException('A bill cannot be a duplicate of itself');
    }
    const lock = (billId: string) =>
      em.findOne(
        Bill,
        { id: billId, household: { id: householdId }, deleted_at: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
    const target = await lock(duplicateOfId);
    if (!target) {
      throw new NotFoundException(`Bill with ID ${duplicateOfId} not found`);
    }
    let original: Bill = target;
    if (target.status === BillStatus.DUPLICATE && target.duplicate_of) {
      const resolved = await lock(target.duplicate_of.id);
      if (!resolved) {
        throw new NotFoundException(
          `Bill with ID ${target.duplicate_of.id} not found`,
        );
      }
      original = resolved;
    }
    // The cycle case: this bill is already a duplicate of the target.
    if (original.id === bill.id) {
      throw new BadRequestException(
        `Bill with ID ${duplicateOfId} is already a duplicate of this bill`,
      );
    }
    if (original.status !== BillStatus.CONFIRMED) {
      throw new BadRequestException(
        `Bill with ID ${original.id} is not confirmed, so it cannot be an original`,
      );
    }
    // Deleted bills included: restoring or reading them must not find a chain.
    await em.nativeUpdate(
      Bill,
      { duplicate_of: bill.id, household: { id: householdId } },
      { duplicate_of: original.id, updated_at: new Date() },
    );
    bill.status = BillStatus.DUPLICATE;
    bill.duplicate_of = original;
  }

  /**
   * Candidates for one saved bill. Never throws: callers answer without
   * suggestions if the look-up fails. A draft whose date was inferred has no
   * reliable date, so only its receipt ids can match. A failed bill always
   * has an inferred date, so the same applies to it.
   */
  async candidatesForBill(
    householdId: string,
    bill: Bill,
    opts: { limit?: number } = {},
  ): Promise<PossibleDuplicateDto[]> {
    try {
      return await this.findCandidates(householdId, this.probeOf(bill), {
        excludeBillId: bill.id,
        fiscalOnly:
          (bill.status === BillStatus.DRAFT ||
            bill.status === BillStatus.FAILED) &&
          bill.bill_date_inferred,
        ...(bill.source === BillSource.BANK && { isBankExpense: true }),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      });
    } catch (err) {
      this.log.error(
        `Looking up possible duplicates of bill ${bill.id} failed`,
        err instanceof Error ? err.stack : String(err),
      );
      return [];
    }
  }

  probeOf(bill: Bill): DuplicateProbe {
    return {
      amount: Number(bill.amount),
      currency: bill.currency ?? null,
      bill_date: bill.bill_date,
      market_id: bill.market?.id ?? null,
      market_name: bill.market?.name ?? bill.market_name_raw ?? null,
      fiscal_register_id: bill.fiscal_register_id ?? null,
      fiscal_receipt_number: bill.fiscal_receipt_number ?? null,
      purchase_time: bill.purchase_time ?? null,
    };
  }
}

/** The later bill_date of a pair (ISO days compare as strings). */
function newest(p: DuplicatePairDto): string {
  return p.bill.bill_date > p.other.bill_date
    ? p.bill.bill_date
    : p.other.bill_date;
}

interface PairIds {
  a_id: string;
  b_id: string;
}

/** The smaller id first, as Postgres compares them. */
function idsOf({ bankBillId, otherId }: BankPair): PairIds {
  return bankBillId < otherId
    ? { a_id: bankBillId, b_id: otherId }
    : { a_id: otherId, b_id: bankBillId };
}

function keyOf({ a_id, b_id }: PairIds): string {
  return `${a_id}|${b_id}`;
}
