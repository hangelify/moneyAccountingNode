import {
  Inject,
  Injectable,
  Logger,
  Optional,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@mikro-orm/nestjs';
import {
  EntityRepository,
  EntityManager,
  LockMode,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import { BankTransaction } from '../../entities/bank-transaction.entity';
import { Bill } from '../../entities/bill.entity';
import { BillSubCategory } from '../../entities/bill-sub-category.entity';
import { Market } from '../../entities/market.entity';
import { MarketService } from '../market';
import { SubCategory } from '../../entities/sub-category.entity';
import { Category } from '../../entities/category.entity';
import type { CategoryGroup } from '../../entities/category-group.entity';
import { User } from '../../entities/user.entity';
import { Household } from '../../entities/household.entity';
import { AiRequest } from '../../entities/ai-request.entity';
import { isCalendarDate, todayIsoDate } from '../../common/utils/calendar-date';
import { withRetries } from '../../common/utils/deadlock';
import { lockHousehold } from '../../common/utils/lock-household';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import { MarketNameSource } from '../../types/market-name-source.enum';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BillStatus } from '../../types/bill-status.enum';
import { BillSource } from '../../types/bill-source.enum';
import { BillParseErrorCode } from '../../types/bill-parse-error.enum';
import { Currency } from '../../types/currency.enum';
import { ListBillsQueryDto } from './dto/list-bills-query.dto';
import {
  LIST_COLUMNS,
  type ListRow,
  type ListWhere,
  listPage,
  listRateRange,
  periodRateRange,
  listWhere,
  pageMeta,
  toListItem,
} from './bill-list-query';
import { CreateBillDto, CreateBillItemDto } from './dto/create-bill.dto';
import { UpdateBillDto } from './dto/update-bill.dto';
import {
  ConfirmBillDto,
  ConfirmBillItemDto,
  NewMarketDto,
} from './dto/confirm-bill.dto';
import type {
  ParsedBillResponseDto,
  ParsedBillItemResponseDto,
} from './dto/parsed-bill-response.dto';
import {
  ITEM_UNITS,
  MAX_AMOUNT,
  MAX_ITEM_NAME_LENGTH,
  MAX_PRICE_PER_UNIT,
  MAX_QUANTITY,
  MAX_WEIGHT_KG,
} from './tasks/schemas/parsed-bill.schema';
import { BillResponseDto } from './dto/bill-response.dto';
import {
  BILL_ITEM_TOLERANCE,
  DEFAULT_BILL_ITEM_TOLERANCE,
} from './bill-totals';
import { applyLineGroup, lockLineGroups } from './line-groups';
import {
  assignLineCategory,
  lineCategoryOf,
  numberOrNull,
  toBillResponse,
  LINE_REFS,
  toCategoryRef,
  toLineGroupRef,
  type LineCategories,
} from './bill-lines';
import {
  applyLineShortcut,
  checkLineShortcut,
  hasLineShortcut,
  sumCents,
  syncManualTotal,
} from './manual-bill-edit';
import {
  BillDetailResponseDto,
  BillItemResponseDto,
  DraftListResponseDto,
} from './dto/bill-detail-response.dto';
import { ListDraftsQueryDto } from './dto/list-drafts-query.dto';
import { BillDuplicatesService } from './bill-duplicates.service';
import { ExchangeRateService } from '../exchange-rate';
import {
  BillConversionService,
  householdConversionJoin,
  loadRateDays,
} from './household-conversion';
import {
  BillListResponseDto,
  PaginationMetaDto,
} from './dto/bill-list-response.dto';
import { BillsByCategoryResponseDto } from './dto/bills-by-category-response.dto';
import {
  andCategory,
  categoryLines,
  countBills,
  inPeriod,
  inSlice,
  limitPeriod,
  type LineSlice,
  outsideLines,
  readSlicePage,
  readSliceTotal,
  type SlicePageRow,
  targetLines,
} from './bill-slice.queries';
import { BillsByCategoryQueryDto } from './dto/bills-by-category-query.dto';
import { readBillBankTransaction } from './bill-bank-transaction';
import { readCategoryRef, readGroupRef } from './bill-slice-refs';
import { BillsByGroupQueryDto } from './dto/bills-by-group-query.dto';
import { BillsByGroupResponseDto } from './dto/bills-by-group-response.dto';
import { OutsideLimitsQueryDto } from './dto/outside-limits-query.dto';
import { BillsOutsideLimitsResponseDto } from './dto/bills-outside-limits-response.dto';

// A draft is saved from the AI output after the call is paid for, so values
// its columns cannot hold become empty instead of failing the INSERT.
const CURRENCIES = new Set<string>(Object.values(Currency));
const UNITS = new Set<string>(ITEM_UNITS);

function inRange(v: number | null | undefined, max: number) {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max
    ? v
    : undefined;
}

function toCurrency(v: string | null): Currency | undefined {
  const code = v?.trim().toUpperCase();
  return code && CURRENCIES.has(code) ? (code as Currency) : undefined;
}

/** A real `YYYY-MM-DD` date, or today (UTC) flagged as inferred. */
function toDraftDate(v: string | null): { date: string; inferred: boolean } {
  return isCalendarDate(v)
    ? { date: v, inferred: false }
    : { date: todayIsoDate(), inferred: true };
}

/** Where an AI draft came from: the stored receipt image and its AI request. */
export interface DraftSource {
  imageSha256: string;
  aiRequestId: string;
  /** Storage key of the receipt image. */
  imageKey?: string;
}

function toDraftItem(it: ParsedBillItemResponseDto) {
  const quantity = inRange(it.quantity, MAX_QUANTITY);
  const confidence = inRange(it.category_confidence, 1);
  return {
    ...it,
    name: it.name.slice(0, MAX_ITEM_NAME_LENGTH),
    quantity:
      quantity !== undefined && Number.isInteger(quantity) && quantity >= 0
        ? quantity
        : null,
    unit: it.unit && UNITS.has(it.unit) ? it.unit : null,
    weight_kg: inRange(it.weight_kg, MAX_WEIGHT_KG) ?? null,
    price_per_kg: inRange(it.price_per_kg, MAX_PRICE_PER_UNIT) ?? null,
    final_price: inRange(it.final_price, MAX_AMOUNT) ?? 0,
    category_confidence:
      confidence !== undefined && confidence >= 0 ? confidence : undefined,
  };
}

/** What the user confirmed instead of what was read off the photo. */
function applyOverrides(bill: Bill, dto: ConfirmBillDto): void {
  bill.bill_date = dto.bill_date;
  bill.bill_date_inferred = false;
  bill.amount = dto.total_amount;
  if (dto.currency !== undefined) bill.currency = dto.currency;
  if (dto.description !== undefined) bill.description = dto.description;
  if (dto.fiscal_register_id !== undefined)
    bill.fiscal_register_id = dto.fiscal_register_id;
  if (dto.fiscal_receipt_number !== undefined)
    bill.fiscal_receipt_number = dto.fiscal_receipt_number;
  if (dto.purchase_time !== undefined) bill.purchase_time = dto.purchase_time;
}

@Injectable()
export class BillCrudService {
  private readonly log = new Logger(BillCrudService.name);

  constructor(
    @InjectRepository(Bill)
    private readonly billRepository: EntityRepository<Bill>,
    @InjectRepository(Market)
    private readonly marketRepository: EntityRepository<Market>,
    @InjectRepository(SubCategory)
    private readonly subCategoryRepository: EntityRepository<SubCategory>,
    private readonly em: EntityManager,
    private readonly exchangeRates: ExchangeRateService,
    private readonly conversion: BillConversionService,
    private readonly duplicates: BillDuplicatesService,
    private readonly markets: MarketService,
    @Optional()
    @Inject(BILL_ITEM_TOLERANCE)
    private readonly itemTolerance: number = DEFAULT_BILL_ITEM_TOLERANCE,
  ) {}

  async createBill(
    householdId: string,
    userId: string,
    dto: CreateBillDto,
  ): Promise<BillDetailResponseDto> {
    let market: Market | null = null;
    if (dto.market_id) {
      market = await this.marketRepository.findOne({
        id: dto.market_id,
        household: { id: householdId },
        deleted_at: null,
      });
      if (!market) {
        throw new BadRequestException(
          `Market with ID ${dto.market_id} not found or belongs to another user`,
        );
      }
    }

    const bill = new Bill();
    bill.household = this.em.getReference(Household, householdId);
    bill.created_by = this.em.getReference(User, userId);
    bill.source = BillSource.MANUAL;
    bill.bill_date = dto.bill_date;
    bill.amount = dto.total_amount;
    bill.description = dto.description;
    bill.currency = dto.currency;
    bill.fiscal_register_id = dto.fiscal_register_id;
    bill.fiscal_receipt_number = dto.fiscal_receipt_number;
    bill.purchase_time = dto.purchase_time;
    if (market) bill.market = market;

    const found = await this.findLineCategories(householdId, dto.items);

    const bscEntities = await this.em.transactional(async (em) => {
      const groups = await lockLineGroups(em, householdId, dto.items);
      const lines = this.toBillItems(bill, dto.items, found, groups);
      em.persist(bill);
      for (const bsc of lines) em.persist(bsc);
      if (dto.duplicate_of_id) {
        // The id is generated by the database: link only once it is set.
        await em.flush();
        await this.duplicates.linkAsDuplicate(
          em,
          bill,
          dto.duplicate_of_id,
          householdId,
        );
      }
      await em.flush();
      return lines;
    });
    await this.warmRate(householdId, bill);
    return {
      ...this.toDetailDto(bill, bscEntities),
      ...(await this.conversion.forBills(householdId, [bill.id])).get(bill.id),
      ...(await this.duplicateInfo(householdId, bill)),
      bank_transaction: await this.bankTransactionOf(
        householdId,
        bill.id,
        userId,
      ),
    };
  }

  async listBills(
    householdId: string,
    filters: ListBillsQueryDto,
  ): Promise<BillListResponseDto> {
    const { where, params } = listWhere(householdId, filters);
    const { page, limit, offset } = listPage(filters);
    const source = this.exchangeRates.source;

    const [countRows, dataRows] = await Promise.all([
      this.em.getConnection().execute(
        `SELECT COUNT(*) AS count
         FROM   bills b
         LEFT   JOIN markets m ON m.id = b.market_id
         WHERE  ${where}`,
        params,
      ) as Promise<{ count: string }[]>,
      this.em.getConnection().execute(
        `SELECT ${LIST_COLUMNS}
         FROM   bills b
         ${householdConversionJoin('b')}
         -- A deleted market still shows on its bills, as history.
         LEFT   JOIN markets m ON m.id = b.market_id
         CROSS  JOIN LATERAL (
                  SELECT coalesce(sum(amount), 0) AS total, count(*) AS count
                  FROM   bill_sub_categories
                  WHERE  bill_id = b.id
                ) i
         WHERE  ${where}
         ORDER  BY b.bill_date DESC, b.created_at DESC, b.id DESC
         LIMIT  ? OFFSET ?`,
        [this.itemTolerance, source, source, ...params, limit, offset],
      ) as Promise<ListRow[]>,
    ]);

    return {
      data: dataRows.map(toListItem),
      meta: pageMeta(Number(countRows[0]?.count ?? 0), page, limit),
    };
  }

  /**
   * Confirmed bills with a line in the category, each with the category's
   * contribution, and the category total over every page (HAN-149). The total
   * rounds per (category, sub-category) as the limits report does, so for the
   * same period it equals the report's spent. 404 when the category is not
   * the household's; an archived one is listed.
   */
  async listBillsByCategory(
    householdId: string,
    categoryId: string,
    filters: BillsByCategoryQueryDto,
    now: Date = new Date(),
  ): Promise<BillsByCategoryResponseDto> {
    if (filters.date !== undefined && filters.period_type === undefined) {
      throw new BadRequestException('date needs period_type');
    }
    const base = listWhere(householdId, filters);
    const conn = this.em.getConnection();
    const category = await readCategoryRef(conn, householdId, categoryId);
    if (!category) throw new NotFoundException('Category not found');

    const period = filters.period_type
      ? limitPeriod(householdId, filters.period_type, filters.date, now)
      : undefined;
    const range = period
      ? periodRateRange(filters, period)
      : listRateRange(filters);
    const currency = range
      ? await this.loadListRates(householdId, range, filters)
      : category.household_currency;

    const slice = period
      ? targetLines(period, `category:${category.id}`)
      : categoryLines(categoryId);
    const list = await this.readSlice(
      slice,
      period ? inPeriod(base, period) : base,
      filters,
    );

    return {
      data: list.rows.map((r) =>
        Object.assign(toListItem(r), {
          category_amount: numberOrNull(r.slice_amount),
        }),
      ),
      meta: list.meta,
      category: {
        id: category.id,
        name: category.name,
        archived: category.archived,
      },
      ...(period && {
        period_type: period.type,
        start: period.start,
        end: period.end,
      }),
      category_total: list.total.total,
      household_currency: currency,
      unconverted_lines: list.total.unconverted_lines,
    };
  }

  /**
   * Confirmed bills of a limit period with a line outside limits (HAN-155):
   * each bill whole with the contribution of those lines, and their total —
   * `other_spent` of the limits report when no other filter is set.
   */
  async listBillsOutsideLimits(
    householdId: string,
    query: OutsideLimitsQueryDto,
    now: Date = new Date(),
  ): Promise<BillsOutsideLimitsResponseDto> {
    const base = listWhere(householdId, query);
    const period = limitPeriod(householdId, query.period_type, query.date, now);
    const currency = await this.loadListRates(
      householdId,
      periodRateRange(query, period),
      query,
    );
    const slice = outsideLines(period);
    const list = await this.readSlice(slice, inPeriod(base, period), query);

    return {
      data: list.rows.map((r) =>
        Object.assign(toListItem(r), {
          other_amount: numberOrNull(r.slice_amount),
        }),
      ),
      meta: list.meta,
      period_type: query.period_type,
      start: period.start,
      end: period.end,
      other_total: list.total.total,
      household_currency: currency,
      unconverted_lines: list.total.unconverted_lines,
    };
  }

  /**
   * Confirmed bills of a limit period with a line counting against the
   * group's limit (HAN-198), each whole with that contribution, and the
   * total: the group's row of the limits report; with `category_id`, the row
   * of the group's breakdown (`none`: lines without a category). 404 for a
   * group not the household's or deleted, and a category not the household's.
   */
  async listBillsByGroup(
    householdId: string,
    groupId: string,
    query: BillsByGroupQueryDto,
    now: Date = new Date(),
  ): Promise<BillsByGroupResponseDto> {
    const base = listWhere(householdId, query);
    const conn = this.em.getConnection();
    const group = await readGroupRef(conn, householdId, groupId);
    if (!group) throw new NotFoundException('Category group not found');
    const categoryId = query.category_id;
    const category =
      categoryId && categoryId !== 'none'
        ? await readCategoryRef(conn, householdId, categoryId)
        : undefined;
    if (categoryId && categoryId !== 'none' && !category) {
      throw new NotFoundException('Category not found');
    }

    const period = limitPeriod(householdId, query.period_type, query.date, now);
    const currency = await this.loadListRates(
      householdId,
      periodRateRange(query, period),
      query,
    );
    // The ids read back, in the database's case: the rule compares text.
    const lines = targetLines(period, `group:${group.id}`);
    const slice = categoryId
      ? andCategory(lines, category ? category.id : null)
      : lines;
    const list = await this.readSlice(slice, inPeriod(base, period), query);

    return {
      data: list.rows.map((r) =>
        Object.assign(toListItem(r), {
          group_amount: numberOrNull(r.slice_amount),
        }),
      ),
      meta: list.meta,
      group,
      category: category
        ? { id: category.id, name: category.name, archived: category.archived }
        : null,
      period_type: query.period_type,
      start: period.start,
      end: period.end,
      group_total: list.total.total,
      household_currency: currency,
      unconverted_lines: list.total.unconverted_lines,
    };
  }

  /** The page of bills of `w` with a line in the slice, and the slice total. */
  private async readSlice(
    slice: LineSlice,
    w: ListWhere,
    filters: ListBillsQueryDto,
  ): Promise<{
    rows: SlicePageRow[];
    meta: PaginationMetaDto;
    total: { total: number; unconverted_lines: number };
  }> {
    const conn = this.em.getConnection();
    const sliced = inSlice(w, slice);
    const { page, limit, offset } = listPage(filters);
    const source = this.exchangeRates.source;
    const [count, total, rows] = await Promise.all([
      countBills(conn, sliced),
      readSliceTotal(conn, { source }, slice, sliced),
      readSlicePage(
        conn,
        { source, itemTolerance: this.itemTolerance, limit, offset },
        slice,
        sliced,
      ),
    ]);
    return { rows, meta: pageMeta(count, page, limit), total };
  }

  /**
   * Loads the missing rates of the list's bill days before it reads them, so
   * its total matches the limits report even on a cold day (HAN-161).
   * Returns the household currency.
   */
  private loadListRates(
    householdId: string,
    range: { start: string; end: string },
    filters: ListBillsQueryDto,
  ): Promise<Currency> {
    return loadRateDays(
      this.em.getConnection(),
      this.exchangeRates,
      householdId,
      range.start,
      range.end,
      filters.currency,
    );
  }

  /** `readerId`: who asks; see `readBillBankTransaction`. */
  async getBill(
    id: string,
    householdId: string,
    readerId?: string,
  ): Promise<BillDetailResponseDto> {
    const bill = await this.billRepository.findOne(
      { id, household: { id: householdId }, deleted_at: null },
      {
        populate: [
          'market',
          'billSubCategories.sub_category.category',
          'billSubCategories.category.group',
          'billSubCategories.group',
        ],
      },
    );
    if (!bill) throw new NotFoundException(`Bill with ID ${id} not found`);
    const conversion = await this.conversion.forBills(householdId, [id]);
    return {
      ...this.toDetailDto(bill, bill.billSubCategories.getItems()),
      ...conversion.get(id),
      ...(await this.duplicateInfo(householdId, bill)),
      bank_transaction: await this.bankTransactionOf(householdId, id, readerId),
    };
  }

  async updateBill(
    id: string,
    householdId: string,
    dto: UpdateBillDto,
    readerId?: string,
  ): Promise<BillDetailResponseDto> {
    const found = await this.checkUpdate(householdId, dto);

    const updated = await this.em.transactional(async (em) => {
      const bill = await em.findOne(
        Bill,
        { id, household: { id: householdId }, deleted_at: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!bill) throw new NotFoundException(`Bill with ID ${id} not found`);
      // Not joined above: FOR UPDATE cannot lock the nullable side of a join.
      await em.populate(bill, ['market']);

      if (dto.market_id !== undefined || dto.new_market) {
        await this.setMarket(em, householdId, bill, dto);
      }
      if (dto.bill_date !== undefined) {
        bill.bill_date = dto.bill_date;
        bill.bill_date_inferred = false;
      }
      if (dto.currency !== undefined) bill.currency = dto.currency;
      if (dto.total_amount !== undefined) bill.amount = dto.total_amount;
      if (dto.description !== undefined) bill.description = dto.description;
      if (dto.fiscal_register_id !== undefined)
        bill.fiscal_register_id = dto.fiscal_register_id;
      if (dto.fiscal_receipt_number !== undefined)
        bill.fiscal_receipt_number = dto.fiscal_receipt_number;
      if (dto.purchase_time !== undefined)
        bill.purchase_time = dto.purchase_time;

      const centsBefore = sumCents(
        await em.find(BillSubCategory, { bill: bill.id }),
      );
      const lines = dto.items
        ? await this.applyItems(em, bill, dto.items, found!)
        : await this.editLines(em, bill, dto, found);
      syncManualTotal(bill, lines, dto, {
        tolerance: this.itemTolerance,
        centsBefore,
      });
      await em.flush();
      if (dto.remember_category) {
        await this.rememberCategory(em, householdId, bill, lines);
      }
      await em.populate(lines, [...LINE_REFS]);
      return { bill, dto: this.toDetailDto(bill, lines) };
    });
    await this.warmRate(householdId, updated.bill);
    return {
      ...updated.dto,
      ...(await this.conversion.forBills(householdId, [id])).get(id),
      ...(await this.duplicateInfo(householdId, updated.bill)),
      bank_transaction: await this.bankTransactionOf(householdId, id, readerId),
    };
  }

  /**
   * Validates an update before it touches the bill, so a rejected update
   * keeps its items; returns the categories its lines or shortcut name.
   */
  private async checkUpdate(
    householdId: string,
    dto: UpdateBillDto,
  ): Promise<LineCategories | undefined> {
    if (dto.market_id !== undefined && dto.new_market !== undefined) {
      throw new BadRequestException(
        'Send either market_id or new_market, not both',
      );
    }
    if (dto.items) {
      if (hasLineShortcut(dto)) {
        throw new BadRequestException(
          'Send either items or category_id, sub_category_id, group_id and note, not both',
        );
      }
      this.checkLineIds(dto.items);
      return this.findLineCategories(householdId, dto.items);
    }
    if (hasLineShortcut(dto))
      return this.findLineCategories(householdId, [dto]);
    return undefined;
  }

  /**
   * Makes the category of a bank bill's only line the one of its market's
   * future bank expenses (HAN-73); a 400 undoes the whole edit.
   */
  private async rememberCategory(
    em: EntityManager,
    householdId: string,
    bill: Bill,
    lines: BillSubCategory[],
  ): Promise<void> {
    const refuse = (why: string): BadRequestException =>
      new BadRequestException(`remember_category: ${why}`);
    if (bill.source !== BillSource.BANK) throw refuse('not a bank bill');
    const [line] = lines;
    if (!line || lines.length !== 1) throw refuse('the bill needs one line');
    if (!bill.market) throw refuse('the bill has no market');
    if (!line.category) throw refuse('the line has no category');
    const written = await this.markets.rememberCategory(em, {
      householdId,
      marketId: bill.market.id,
      category_id: line.category.id,
      sub_category_id: line.sub_category?.id ?? null,
      source: MarketCategorySource.USER,
    });
    if (!written) throw refuse('the market or the category is deleted');
  }

  /** The bill's lines, with the shortcut fields applied to its only one. */
  private async editLines(
    em: EntityManager,
    bill: Bill,
    dto: UpdateBillDto,
    found: LineCategories | undefined,
  ): Promise<BillSubCategory[]> {
    // Before the lines: the order a group delete takes its locks in.
    const groups = found
      ? await lockLineGroups(em, bill.household.id, [dto])
      : new Map<string, CategoryGroup>();
    const lines = await em.find(
      BillSubCategory,
      { bill: bill.id },
      { orderBy: { position: 'asc', id: 'asc' } },
    );
    const [only] = lines;
    if (found && hasLineShortcut(dto)) {
      checkLineShortcut(bill, lines);
      if (only) applyLineShortcut(only, dto, found, groups);
    }
    return lines;
  }

  async softDeleteBill(id: string, householdId: string): Promise<void> {
    await this.em.transactional(async (em) => {
      const bill = await em.findOne(
        Bill,
        { id, household: { id: householdId }, deleted_at: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!bill) throw new NotFoundException(`Bill with ID ${id} not found`);
      bill.deleted_at = new Date();
      await em.flush();
      // Skipped in its bank statement, or the statement would still hold the
      // transaction as spent (HAN-68). Any other way to delete a confirmed
      // bill must do the same. Not limited to the household: the row stays
      // where the statement was imported when its bill is moved.
      await em.nativeUpdate(
        BankTransaction,
        {
          bill: bill.id,
          status: {
            $in: [BankTransactionStatus.CREATED, BankTransactionStatus.LINKED],
          },
        },
        { status: BankTransactionStatus.SKIPPED_BY_USER, bill: null },
      );
      // A confirmed bill may be the original of others; keep the purchase counted.
      if (bill.status === BillStatus.CONFIRMED) {
        await this.duplicates.promoteAfterDelete(em, bill.id);
      }
    });
  }

  async createDraftFromParsed(
    householdId: string,
    userId: string,
    dto: ParsedBillResponseDto,
    source?: DraftSource,
  ): Promise<{ id: string; duplicate: boolean }> {
    const bill = new Bill();
    bill.household = this.em.getReference(Household, householdId);
    bill.created_by = this.em.getReference(User, userId);
    bill.status = BillStatus.DRAFT;
    bill.source = BillSource.PHOTO;
    bill.market_name_raw = dto.market_name ?? undefined;
    const billDate = toDraftDate(dto.bill_date);
    bill.bill_date = billDate.date;
    bill.bill_date_inferred = billDate.inferred;
    if (source) {
      bill.image_sha256 = source.imageSha256;
      if (source.imageKey) bill.image_key = source.imageKey;
      bill.ai_request = this.em.getReference(AiRequest, source.aiRequestId);
    }
    bill.amount = inRange(dto.total_amount, MAX_AMOUNT) ?? 0;
    bill.currency = toCurrency(dto.currency);
    bill.fiscal_register_id = dto.fiscal_register_id ?? undefined;
    bill.fiscal_receipt_number = dto.fiscal_receipt_number ?? undefined;
    bill.purchase_time = dto.purchase_time ?? undefined;
    this.em.persist(bill);

    const subCats = await this.findDraftSubCategories(householdId, dto.items);
    const cats = await this.findDraftCategories(householdId, dto.items);
    // One row per receipt line, even when lines share a sub-category.
    for (const [position, raw] of dto.items.entries()) {
      const item = toDraftItem(raw);
      const bsc = new BillSubCategory();
      bsc.bill = bill;
      bsc.position = position;
      bsc.raw_name = item.name;
      bsc.product_count = item.quantity ?? 1;
      bsc.amount = item.final_price;
      if (item.weight_kg != null) bsc.product_weight = item.weight_kg;
      if (item.unit != null) bsc.unit = item.unit;
      // DTO field is price_per_kg; entity is price_per_unit (unit varies: kg, l, piece)
      if (item.price_per_kg != null) bsc.price_per_unit = item.price_per_kg;
      bsc.category_confidence = item.category_confidence;
      if (item.category_reasoning != null)
        bsc.category_reasoning = item.category_reasoning;
      // A known sub-category decides the category; otherwise the line keeps
      // the category the model could still name (HAN-96).
      const subCat = item.sub_category
        ? subCats.get(item.sub_category.id)
        : undefined;
      const cat = item.category ? cats.get(item.category.id) : undefined;
      assignLineCategory(bsc, subCat ?? null, cat ?? null);
      this.em.persist(bsc);
    }

    try {
      await this.em.flush();
    } catch (err) {
      // The same image was uploaded concurrently and its draft won the
      // unique index: answer with that draft.
      if (source && err instanceof UniqueConstraintViolationException) {
        this.em.clear();
        const existing = await this.billRepository.findOne(
          this.openDraftOfImage(householdId, source.imageSha256),
          { fields: ['id'] },
        );
        if (existing) return { id: existing.id, duplicate: true };
      }
      throw err;
    }
    return { id: bill.id, duplicate: false };
  }

  /**
   * A photo that could not become a draft, kept with its error so the user
   * can see it and fill the bill in by hand. Persists on the caller's `em`
   * without flushing, so the caller owns the transaction.
   */
  createFailedBill(
    em: EntityManager,
    args: {
      householdId: string;
      userId: string | null;
      imageKey: string;
      imageSha256: string;
      code: BillParseErrorCode;
      message: string;
      aiRequestId?: string | null;
    },
  ): Bill {
    const bill = new Bill();
    bill.household = em.getReference(Household, args.householdId);
    if (args.userId) bill.created_by = em.getReference(User, args.userId);
    bill.status = BillStatus.FAILED;
    bill.source = BillSource.PHOTO;
    bill.amount = 0;
    bill.bill_date = todayIsoDate();
    bill.bill_date_inferred = true;
    bill.image_key = args.imageKey;
    bill.image_sha256 = args.imageSha256;
    bill.parse_error_code = args.code;
    bill.parse_error_message = args.message;
    if (args.aiRequestId) {
      bill.ai_request = em.getReference(AiRequest, args.aiRequestId);
    }
    em.persist(bill);
    return bill;
  }

  /** The open draft saved from this image, shaped like a fresh parse. */
  async findDraftByImageHash(
    householdId: string,
    imageSha256: string,
  ): Promise<{
    parsed: ParsedBillResponseDto;
    requestId: string | null;
  } | null> {
    const bill = await this.billRepository.findOne(
      this.openDraftOfImage(householdId, imageSha256),
      {
        populate: [
          'billSubCategories.sub_category.category',
          'billSubCategories.category.group',
          'billSubCategories.group',
        ],
      },
    );
    if (!bill) return null;
    return {
      requestId: bill.ai_request?.id ?? null,
      parsed: {
        draft_id: bill.id,
        market_name: bill.market_name_raw ?? null,
        bill_date: bill.bill_date_inferred ? null : bill.bill_date,
        currency: bill.currency ?? null,
        total_amount: Number(bill.amount),
        fiscal_register_id: bill.fiscal_register_id ?? null,
        fiscal_receipt_number: bill.fiscal_receipt_number ?? null,
        purchase_time: bill.purchase_time ?? null,
        items: bill.billSubCategories.getItems().map(
          (bsc): ParsedBillItemResponseDto => ({
            id: bsc.id,
            name: bsc.raw_name,
            // A weight-priced line is saved with a count of 1.
            quantity: bsc.product_weight == null ? bsc.product_count : null,
            unit: (bsc.unit ?? null) as ParsedBillItemResponseDto['unit'],
            weight_kg: numberOrNull(bsc.product_weight),
            price_per_kg: numberOrNull(bsc.price_per_unit),
            final_price: Number(bsc.amount),
            sub_category: bsc.sub_category
              ? {
                  id: bsc.sub_category.id,
                  name: bsc.sub_category.name,
                  category_name: bsc.sub_category.category?.name ?? '',
                }
              : null,
            category: toCategoryRef(bsc.category),
            group: toLineGroupRef(bsc),
            category_confidence: Number(bsc.category_confidence ?? 0),
            category_reasoning: bsc.category_reasoning ?? undefined,
          }),
        ),
      },
    };
  }

  /** S3 key of the receipt photo a draft or failed bill of this household came from. */
  async getDraftImageKey(id: string, householdId: string): Promise<string> {
    const bill = await this.billRepository.findOne(
      {
        id,
        household: { id: householdId },
        status: { $in: [BillStatus.DRAFT, BillStatus.FAILED] },
        deleted_at: null,
      },
      { populate: ['ai_request'] },
    );
    const key = bill?.image_key ?? bill?.ai_request?.image_s3_keys?.[0];
    if (!key) {
      throw new NotFoundException(`No image for draft bill with ID ${id}`);
    }
    return key;
  }

  private openDraftOfImage(householdId: string, imageSha256: string) {
    return {
      household: { id: householdId },
      image_sha256: imageSha256,
      status: BillStatus.DRAFT,
      deleted_at: null,
    };
  }

  async listDrafts(
    householdId: string,
    query: ListDraftsQueryDto,
  ): Promise<DraftListResponseDto> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const [bills, total] = await this.billRepository.findAndCount(
      {
        household: { id: householdId },
        status:
          query.status === 'failed' ? BillStatus.FAILED : BillStatus.DRAFT,
        deleted_at: null,
      },
      {
        populate: [
          'market',
          'billSubCategories.sub_category.category',
          'billSubCategories.category.group',
          'billSubCategories.group',
        ],
        orderBy: { created_at: 'desc', id: 'desc' },
        limit,
        offset: (page - 1) * limit,
      },
    );
    return {
      data: bills.map((b) =>
        this.toDetailDto(b, b.billSubCategories.getItems()),
      ),
      meta: { total, page, limit, total_pages: Math.ceil(total / limit) },
    };
  }

  async confirmBill(
    id: string,
    householdId: string,
    userId: string,
    dto: ConfirmBillDto,
  ): Promise<BillDetailResponseDto> {
    // Validate before touching the draft: a rejected confirm keeps its items.
    this.checkLineIds(dto.items);
    if (dto.duplicate_of_id && dto.replaces_bill_id) {
      throw new BadRequestException(
        'Send either duplicate_of_id or replaces_bill_id, not both',
      );
    }
    const confirmed = await withRetries(() =>
      this.confirmOnce(id, householdId, userId, dto),
    );
    await this.warmRate(householdId, confirmed.bill);
    return {
      ...confirmed.dto,
      ...(await this.conversion.forBills(householdId, [id])).get(id),
      ...(await this.duplicateInfo(householdId, confirmed.bill)),
      bank_transaction: await this.bankTransactionOf(householdId, id, userId),
    };
  }

  /**
   * One attempt to confirm, with an entity manager of its own: nothing of an
   * attempt that ended in a deadlock gets into the next one. Locks the
   * household first, so confirming a bank statement and other photos wait.
   */
  private async confirmOnce(
    id: string,
    householdId: string,
    userId: string,
    dto: ConfirmBillDto,
  ): Promise<{ bill: Bill; dto: BillDetailResponseDto }> {
    const own = this.em.fork();
    const found = await this.findLineCategories(householdId, dto.items, own);

    return own.transactional(async (em) => {
      await lockHousehold(em, householdId);
      const named = dto.duplicate_of_id ?? dto.replaces_bill_id;
      const locked = await this.duplicates.lockForConfirm(
        em,
        householdId,
        named ? [id, named] : [id],
        named
          ? undefined
          : { amount: dto.total_amount, bill_date: dto.bill_date },
      );
      // Not filtered by status: a concurrent confirm waits on the row lock,
      // then sees CONFIRMED here and gets 409 instead of writing its items.
      const bill = await em.findOne(
        Bill,
        { id, household: { id: householdId }, deleted_at: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!bill)
        throw new NotFoundException(`Draft bill with ID ${id} not found`);
      if (bill.status !== BillStatus.DRAFT && bill.status !== BillStatus.FAILED)
        throw new ConflictException(`Bill with ID ${id} is not a draft`);
      // The check constraint ties the error to the failed status, so both
      // go in the same flush as the status change.
      bill.parse_error_code = null;
      bill.parse_error_message = null;

      bill.confirmed_by = em.getReference(User, userId);
      bill.confirmed_at = new Date();

      await this.setMarket(em, householdId, bill, dto);

      applyOverrides(bill, dto);
      const bscEntities = await this.applyItems(em, bill, dto.items, found);

      if (dto.duplicate_of_id) {
        await this.duplicates.linkAsDuplicate(
          em,
          bill,
          dto.duplicate_of_id,
          householdId,
        );
      } else {
        bill.status = BillStatus.CONFIRMED;
        // An original must be confirmed in the database too.
        await em.flush();
        await this.replaceBankBill(em, bill, dto, locked);
      }
      await em.flush();
      // A kept draft line's manual group is a bare reference.
      await em.populate(bscEntities, [...LINE_REFS]);
      return { bill, dto: this.toDetailDto(bill, bscEntities) };
    });
  }

  /** The bank expense the user named, else the sure one of a photo. */
  private async replaceBankBill(
    em: EntityManager,
    bill: Bill,
    { replaces_bill_id }: ConfirmBillDto,
    locked: ReadonlySet<string>,
  ): Promise<void> {
    const householdId = bill.household.id;
    if (replaces_bill_id) {
      await this.duplicates.replaceBankBill(
        em,
        bill,
        replaces_bill_id,
        householdId,
      );
    } else if (bill.source === BillSource.PHOTO) {
      await this.duplicates.replaceSureBankBill(em, bill, householdId, locked);
    }
  }

  /** The statement row behind a bill of the household; runs after the write. */
  private bankTransactionOf(
    householdId: string,
    billId: string,
    readerId: string | undefined,
  ): Promise<BillDetailResponseDto['bank_transaction']> {
    return readBillBankTransaction(
      this.em.getConnection(),
      householdId,
      billId,
      readerId,
    );
  }

  /**
   * Candidates for a bill that is already saved and the bank expense it
   * replaced, or its original when it was marked as a duplicate. Runs after
   * the write has committed.
   */
  private async duplicateInfo(
    householdId: string,
    bill: Bill,
  ): Promise<
    Pick<
      BillDetailResponseDto,
      'possible_duplicates' | 'duplicate_of' | 'replaced_bill'
    >
  > {
    if (bill.status === BillStatus.DUPLICATE && bill.duplicate_of) {
      return {
        possible_duplicates: [],
        duplicate_of: await this.duplicates.originalOf(
          householdId,
          bill.duplicate_of.id,
        ),
        replaced_bill: null,
      };
    }
    return {
      possible_duplicates: await this.duplicates.candidatesForBill(
        householdId,
        bill,
      ),
      duplicate_of: null,
      replaced_bill: await this.duplicates.replacedBy(householdId, bill),
    };
  }

  /**
   * Saves the bill's day of rates once the write has committed, so reads
   * never wait on the provider. A bill in the household's currency or without
   * one needs no rate. Never throws: the write stands even if the rate API is
   * down.
   */
  private async warmRate(householdId: string, bill: Bill): Promise<void> {
    if (!bill.currency) return;
    // The write has committed: failing here would invite a duplicate retry.
    try {
      const household = await this.em.findOne(
        Household,
        { id: householdId },
        { fields: ['currency'] },
      );
      if (!household || household.currency === bill.currency) return;
      await this.exchangeRates.ensureDays([bill.bill_date], { max: 1 });
    } catch (e) {
      this.log.warn(
        `Could not save rates for bill ${bill.id}: ${(e as Error).message}`,
      );
    }
  }

  /**
   * Loads the household's sub-categories for `items` in one query.
   * Throws 400 on an unknown id.
   */
  private async findSubCategories(
    householdId: string,
    items: { sub_category_id?: string | null }[],
    em: EntityManager,
  ): Promise<Map<string, SubCategory>> {
    const ids = new Set<string>();
    for (const { sub_category_id } of items) {
      if (sub_category_id) ids.add(sub_category_id);
    }
    if (!ids.size) return new Map();

    const found = await em.getRepository(SubCategory).find(
      {
        id: { $in: [...ids] },
        deleted_at: null,
        category: { household: { id: householdId }, deleted_at: null },
      },
      // The group too: a written line answers it.
      { populate: ['category.group'] },
    );
    const byId = new Map(found.map((s) => [s.id, s]));
    const missing = [...ids].filter((sid) => !byId.has(sid));
    if (missing.length) {
      throw new BadRequestException(
        `SubCategory with ID ${missing.join(', ')} not found or belongs to another user`,
      );
    }
    return byId;
  }

  /**
   * The household's live categories named by `category_id`, by id. Throws
   * 400 on an unknown id.
   */
  private async findCategories(
    householdId: string,
    items: { category_id?: string }[],
    em: EntityManager,
  ): Promise<Map<string, Category>> {
    const ids = new Set<string>();
    for (const { category_id } of items) {
      if (category_id) ids.add(category_id);
    }
    if (!ids.size) return new Map();

    const found = await em.find(
      Category,
      {
        id: { $in: [...ids] },
        household: { id: householdId },
        deleted_at: null,
      },
      // A written line answers its category's group.
      { populate: ['group'] },
    );
    const byId = new Map(found.map((c) => [c.id, c]));
    const missing = [...ids].filter((cid) => !byId.has(cid));
    if (missing.length) {
      throw new BadRequestException(
        `Category with ID ${missing.join(', ')} not found or belongs to another user`,
      );
    }
    return byId;
  }

  /**
   * The sub-categories and categories the items name. Throws 400 on an
   * unknown id, or on an item whose sub-category is not of its category.
   * `em` keeps them, so the lines must be written with it.
   */
  private async findLineCategories(
    householdId: string,
    items: { sub_category_id?: string | null; category_id?: string }[],
    em: EntityManager = this.em,
  ): Promise<LineCategories> {
    const found: LineCategories = {
      subCats: await this.findSubCategories(householdId, items, em),
      categories: await this.findCategories(householdId, items, em),
    };
    for (const item of items) {
      const { subCat, category } = lineCategoryOf(item, found);
      if (subCat && category && subCat.category.id !== category.id) {
        throw new BadRequestException(
          `SubCategory with ID ${subCat.id} is not in Category with ID ${category.id}`,
        );
      }
    }
    return found;
  }

  /**
   * The household's sub-categories the model picked for a draft, with their
   * categories, in one query. Soft-deleted ones count: one may be deleted
   * between the parse and the save. An id the household does not own is
   * left out, and its line is saved without a sub-category.
   */
  private async findDraftSubCategories(
    householdId: string,
    items: ParsedBillItemResponseDto[],
  ): Promise<Map<string, SubCategory>> {
    const ids = new Set<string>();
    for (const { sub_category } of items) {
      if (sub_category) ids.add(sub_category.id);
    }
    if (!ids.size) return new Map();

    const found = await this.subCategoryRepository.find(
      { id: { $in: [...ids] }, category: { household: { id: householdId } } },
      { populate: ['category'] },
    );
    return new Map(found.map((s) => [s.id, s]));
  }

  /**
   * The household's live categories named by draft lines, by id. An unknown
   * or deleted id is left out instead of failing: the AI call is paid for.
   */
  private async findDraftCategories(
    householdId: string,
    items: ParsedBillItemResponseDto[],
  ): Promise<Map<string, Category>> {
    const ids = new Set<string>();
    for (const { category } of items) {
      if (category) ids.add(category.id);
    }
    if (!ids.size) return new Map();

    const found = await this.em.find(Category, {
      id: { $in: [...ids] },
      household: { id: householdId },
      deleted_at: null,
    });
    return new Map(found.map((c) => [c.id, c]));
  }

  /** Throws 400 when two items name the same bill line. */
  private checkLineIds(items: { id?: string }[]): void {
    const lineIds = new Set<string>();
    for (const { id: lineId } of items) {
      if (!lineId) continue;
      if (lineIds.has(lineId)) {
        throw new BadRequestException(`Duplicate item id ${lineId} in items`);
      }
      lineIds.add(lineId);
    }
  }

  /**
   * Gives the bill the market named by `market_id` (400 when it is not the
   * household's) or found or created from `new_market`, and none when neither
   * is given. A receipt keeps the name printed on it; any other bill keeps
   * the name typed for this market (HAN-74): "Linella 222" of "Linella".
   */
  private async setMarket(
    em: EntityManager,
    householdId: string,
    bill: Bill,
    dto: { market_id?: string | null; new_market?: NewMarketDto },
  ): Promise<void> {
    const isReceipt = bill.source === BillSource.PHOTO;
    bill.market = await this.resolveMarket(
      em,
      householdId,
      dto,
      isReceipt ? MarketNameSource.RECEIPT : MarketNameSource.MANUAL,
    );
    if (!isReceipt) {
      bill.market_name_raw = dto.market_id
        ? null
        : (dto.new_market?.name ?? null);
    }
  }

  private async resolveMarket(
    em: EntityManager,
    householdId: string,
    dto: { market_id?: string | null; new_market?: NewMarketDto },
    source: MarketNameSource,
  ): Promise<Market | null> {
    if (dto.market_id) {
      const live = await this.markets.holdLive(em, householdId, [
        dto.market_id,
      ]);
      if (!live.has(dto.market_id)) {
        throw new BadRequestException(
          `Market with ID ${dto.market_id} not found or belongs to another user`,
        );
      }
      return em.findOneOrFail(Market, dto.market_id);
    }
    if (dto.new_market) {
      return this.markets.findOrCreate(em, householdId, dto.new_market, source);
    }
    return null;
  }

  /**
   * Updates the bill lines named by id in place, adds the lines without
   * one and removes the rest. A kept line keeps what the model read (name,
   * unit, confidence) unless the user changed it. The lines take the order
   * of `items`.
   */
  private async applyItems(
    em: EntityManager,
    bill: Bill,
    items: ConfirmBillItemDto[],
    found: LineCategories,
  ): Promise<BillSubCategory[]> {
    // Before the lines: the order a group delete takes its locks in.
    const groups = await lockLineGroups(em, bill.household.id, items);
    const drafted = new Map(
      (await em.find(BillSubCategory, { bill: bill.id })).map((l) => [l.id, l]),
    );
    const lines = items.map((item, position) => {
      const { subCat, category } = lineCategoryOf(item, found);
      let bsc: BillSubCategory;
      if (item.id) {
        const draftLine = drafted.get(item.id);
        if (!draftLine) {
          throw new BadRequestException(
            `Item with ID ${item.id} is not a line of this bill`,
          );
        }
        drafted.delete(item.id);
        bsc = draftLine;
        // The model's confidence and reasoning were about its sub-category,
        // or, on a line without one, its category.
        if (
          (bsc.sub_category?.id ?? null) !== (subCat?.id ?? null) ||
          (!subCat && (bsc.category?.id ?? null) !== (category?.id ?? null))
        ) {
          bsc.category_confidence = null;
          bsc.category_reasoning = null;
        }
        // The unit price was read off the receipt for the old amount and
        // weight (or count, on a line sold by the piece).
        const weight = item.product_weight ?? null;
        if (
          Number(bsc.amount) !== item.amount ||
          numberOrNull(bsc.product_weight) !== weight ||
          (weight === null && bsc.product_count !== item.product_count)
        ) {
          bsc.price_per_unit = null;
        }
      } else {
        bsc = new BillSubCategory();
        bsc.bill = bill;
        em.persist(bsc);
      }
      bsc.position = position;
      assignLineCategory(bsc, subCat, category);
      applyLineGroup(bsc, item.group_id, groups);
      // The DTO requires raw_name on a new line with none of them.
      bsc.raw_name =
        item.raw_name ??
        bsc.raw_name ??
        (subCat ?? category ?? bsc.group)!.name;
      bsc.product_count = item.product_count;
      bsc.amount = item.amount;
      bsc.product_weight = item.product_weight ?? null;
      return bsc;
    });
    for (const left of drafted.values()) em.remove(left);
    return lines;
  }

  private toBillItems(
    bill: Bill,
    items: CreateBillItemDto[],
    found: LineCategories,
    groups: Map<string, CategoryGroup>,
  ): BillSubCategory[] {
    return items.map((item, position) => {
      // The DTO requires a sub-category, a category or a group.
      const { subCat, category } = lineCategoryOf(item, found);
      const bsc = new BillSubCategory();
      bsc.bill = bill;
      bsc.position = position;
      assignLineCategory(bsc, subCat, category);
      applyLineGroup(bsc, item.group_id, groups);
      bsc.raw_name = (subCat ?? category ?? bsc.group)!.name;
      bsc.product_count = item.product_count;
      bsc.amount = item.amount;
      if (item.product_weight !== undefined)
        bsc.product_weight = item.product_weight;
      return bsc;
    });
  }

  private toListDto(bill: Bill, items: BillSubCategory[]): BillResponseDto {
    return toBillResponse(bill, items, this.itemTolerance);
  }

  private toDetailDto(
    bill: Bill,
    items: BillSubCategory[],
  ): BillDetailResponseDto {
    return {
      ...this.toListDto(bill, items),
      status: bill.status,
      parse_error_code: bill.parse_error_code ?? null,
      parse_error_message: bill.parse_error_message ?? null,
      market_name_raw: bill.market_name_raw ?? undefined,
      bill_date_inferred: bill.bill_date_inferred,
      fiscal_register_id: bill.fiscal_register_id ?? null,
      fiscal_receipt_number: bill.fiscal_receipt_number ?? null,
      purchase_time: bill.purchase_time ?? null,
      items: items.map(
        (bsc): BillItemResponseDto => ({
          id: bsc.id,
          raw_name: bsc.raw_name,
          unit: bsc.unit ?? undefined,
          price_per_unit: numberOrNull(bsc.price_per_unit) ?? undefined,
          category_confidence:
            numberOrNull(bsc.category_confidence) ?? undefined,
          category_reasoning: bsc.category_reasoning ?? undefined,
          sub_category: bsc.sub_category
            ? {
                id: bsc.sub_category.id,
                name: bsc.sub_category.name,
                category_name: bsc.sub_category.category?.name ?? '',
              }
            : null,
          category: toCategoryRef(bsc.category),
          group: toLineGroupRef(bsc),
          product_count: bsc.product_count,
          // decimal columns are read back as strings.
          amount: Number(bsc.amount),
          product_weight: numberOrNull(bsc.product_weight) ?? undefined,
        }),
      ),
    };
  }
}
