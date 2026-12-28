import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  EntityManager,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import { Bill, BILLS_CLIENT_BATCH_UNIQUE } from '../../entities/bill.entity';
import { Category } from '../../entities/category.entity';
import type { CategoryGroup } from '../../entities/category-group.entity';
import { Household } from '../../entities/household.entity';
import { Market } from '../../entities/market.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { User } from '../../entities/user.entity';
import { BillSource } from '../../types/bill-source.enum';
import { BillStatus } from '../../types/bill-status.enum';
import { Currency } from '../../types/currency.enum';
import { ExchangeRateService } from '../exchange-rate';
import { MarketService } from '../market';
import { warmBillRates } from './bill-rates';
import { toBillResponse } from './bill-lines';
import { findLockedGroups } from './line-groups';
import {
  addRowLines,
  type BatchRefs,
  groupErrors,
  rejectRows,
  rowErrors,
  rowParts,
} from './manual-batch-lines';
import {
  BILL_ITEM_TOLERANCE,
  DEFAULT_BILL_ITEM_TOLERANCE,
} from './bill-totals';
import { BillConversionService } from './household-conversion';
import { ManualBatchDto, ManualBatchRowDto } from './dto/manual-batch.dto';
import {
  ManualBatchBillDto,
  ManualBatchResponseDto,
} from './dto/manual-batch-response.dto';

/**
 * Saves the manual quick-entry form: each row becomes a confirmed bill with
 * one line (HAN-48), or one line per part of a split row (HAN-175). The
 * batch is all or nothing, and `client_batch_id` makes a resent submit return
 * the bills it saved instead of copies.
 */
@Injectable()
export class ManualBillBatchService {
  private readonly log = new Logger(ManualBillBatchService.name);

  constructor(
    private readonly em: EntityManager,
    private readonly markets: MarketService,
    private readonly exchangeRates: ExchangeRateService,
    private readonly conversion: BillConversionService,
    @Optional()
    @Inject(BILL_ITEM_TOLERANCE)
    private readonly itemTolerance: number = DEFAULT_BILL_ITEM_TOLERANCE,
  ) {}

  /** `created` is false when the key was used before: nothing was saved. */
  async createBatch(
    householdId: string,
    userId: string,
    dto: ManualBatchDto,
  ): Promise<{ created: boolean; body: ManualBatchResponseDto }> {
    const saved = await this.replay(householdId, dto.client_batch_id);
    if (saved) return { created: false, body: saved };

    const refs = await this.checkRows(householdId, dto.rows);
    const household = await this.em.findOneOrFail(
      Household,
      { id: householdId },
      { fields: ['currency'] },
    );

    let bills: Bill[];
    try {
      bills = await this.em.transactional((em) =>
        this.write(em, householdId, userId, household.currency, dto, refs),
      );
    } catch (err) {
      // The same submit, sent twice at once: the other one saved it.
      if (
        err instanceof UniqueConstraintViolationException &&
        (err as { constraint?: string }).constraint ===
          BILLS_CLIENT_BATCH_UNIQUE
      ) {
        this.em.clear();
        const other = await this.replay(householdId, dto.client_batch_id);
        if (other) return { created: false, body: other };
      }
      throw err;
    }

    await warmBillRates(
      { rates: this.exchangeRates, log: this.log },
      household.currency,
      bills,
      'a manual batch',
    );
    return {
      created: true,
      body: await this.toResponse(householdId, dto.client_batch_id, bills),
    };
  }

  /** The bills a used key saved, deleted ones included; null for a new key. */
  private async replay(
    householdId: string,
    key: string,
  ): Promise<ManualBatchResponseDto | null> {
    const bills = await this.em.find(
      Bill,
      { household: householdId, client_batch_id: key },
      {
        populate: ['market', 'billSubCategories'],
        orderBy: { client_batch_index: 'asc' },
      },
    );
    if (!bills.length) return null;
    return this.toResponse(householdId, key, bills);
  }

  /**
   * Loads what the rows name, live and in the household, and throws 400 with
   * every bad row when one names something else.
   */
  private async checkRows(
    householdId: string,
    rows: ManualBatchRowDto[],
  ): Promise<BatchRefs> {
    const parts = rows.flatMap(rowParts);
    const ids = <T>(items: T[], pick: (x: T) => string | undefined) => [
      ...new Set(items.map(pick).filter((v): v is string => !!v)),
    ];
    const categoryIds = ids(parts, (p) => p.category_id);
    const subCatIds = ids(parts, (p) => p.sub_category_id);
    const marketIds = ids(rows, (r) => r.market_id);

    const refs: BatchRefs = {
      categories: new Map(
        (categoryIds.length
          ? await this.em.find(Category, {
              id: { $in: categoryIds },
              household: householdId,
              deleted_at: null,
            })
          : []
        ).map((c) => [c.id, c]),
      ),
      subCats: new Map(
        (subCatIds.length
          ? await this.em.find(
              SubCategory,
              {
                id: { $in: subCatIds },
                deleted_at: null,
                category: { household: householdId, deleted_at: null },
              },
              { populate: ['category'] },
            )
          : []
        ).map((s) => [s.id, s]),
      ),
      markets: new Map(
        (marketIds.length
          ? await this.em.find(Market, {
              id: { $in: marketIds },
              household: householdId,
              deleted_at: null,
            })
          : []
        ).map((m) => [m.id, m]),
      ),
    };

    const errors = rows.flatMap((row, index) => rowErrors(row, index, refs));
    if (errors.length) rejectRows(errors);
    return refs;
  }

  private async write(
    em: EntityManager,
    householdId: string,
    userId: string,
    householdCurrency: Currency,
    dto: ManualBatchDto,
    refs: BatchRefs,
  ): Promise<Bill[]> {
    // One market per name, ignoring case; the first spelling names it.
    const spellings = new Map<string, string>();
    for (const { market_name: name } of dto.rows) {
      if (name && !spellings.has(name.toLowerCase())) {
        spellings.set(name.toLowerCase(), name);
      }
    }
    // Created in name order, so two batches naming the same new markets
    // lock them in the same order and cannot deadlock (HAN-131).
    const byName = new Map<string, Market>();
    // The keys are unique, so no two compare equal.
    for (const [key, name] of [...spellings].sort(([x], [y]) =>
      x < y ? -1 : 1,
    )) {
      byName.set(
        key,
        await this.markets.findOrCreate(em, householdId, { name }),
      );
    }

    // Checked before the transaction; a merge may have deleted some since.
    const live = await this.markets.holdLive(em, householdId, [
      ...refs.markets.keys(),
    ]);
    const markets = new Map([...refs.markets].filter(([id]) => live.has(id)));
    const errors = dto.rows.flatMap((row, index) =>
      rowErrors(row, index, { ...refs, markets }),
    );
    if (errors.length) rejectRows(errors);

    const groups = await this.lockGroups(em, householdId, dto.rows);

    const bills = dto.rows.map((row, index) => {
      const bill = new Bill();
      bill.household = em.getReference(Household, householdId);
      bill.created_by = em.getReference(User, userId);
      bill.source = BillSource.MANUAL;
      bill.status = BillStatus.CONFIRMED;
      bill.bill_date = row.bill_date;
      bill.amount = row.amount;
      // A bill without a currency is left out of the household totals.
      bill.currency = row.currency ?? householdCurrency;
      bill.client_batch_id = dto.client_batch_id;
      bill.client_batch_index = index;
      const market = row.market_id
        ? refs.markets.get(row.market_id)
        : row.market_name
          ? byName.get(row.market_name.toLowerCase())
          : undefined;
      if (market) bill.market = market;
      // The name as typed: "Linella 222" of the market "Linella" (HAN-74).
      if (!row.market_id) bill.market_name_raw = row.market_name;

      addRowLines(bill, row, index, { refs, groups });
      em.persist(bill);
      return bill;
    });
    await em.flush();
    return bills;
  }

  /**
   * The groups the rows' lines name, locked for the write; 400 by row and
   * field when one is unknown, deleted or of another household.
   */
  private async lockGroups(
    em: EntityManager,
    householdId: string,
    rows: ManualBatchRowDto[],
  ): Promise<Map<string, CategoryGroup>> {
    const parts = rows.flatMap(rowParts);
    const groups = await findLockedGroups(
      em,
      householdId,
      parts.flatMap((p) => (p.group_id ? [p.group_id] : [])),
    );
    const errors = groupErrors(parts, groups);
    if (errors.length) rejectRows(errors);
    return groups;
  }

  private async toResponse(
    householdId: string,
    key: string,
    bills: Bill[],
  ): Promise<ManualBatchResponseDto> {
    const converted = await this.conversion.forBills(
      householdId,
      bills.map((b) => b.id),
    );
    return {
      client_batch_id: key,
      bills: bills.map((bill): ManualBatchBillDto => {
        const conversion = converted.get(bill.id);
        return {
          ...toBillResponse(
            bill,
            bill.billSubCategories.getItems(),
            this.itemTolerance,
          ),
          status: bill.status,
          duplicate_of_id: bill.duplicate_of?.id ?? null,
          household_currency: conversion?.household_currency,
          household_amount: conversion?.household_amount ?? null,
          deleted_at: bill.deleted_at?.toISOString() ?? null,
        };
      }),
    };
  }
}
