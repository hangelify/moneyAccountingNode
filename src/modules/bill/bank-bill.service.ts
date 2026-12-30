import { Injectable, Logger } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import { Bill } from '../../entities/bill.entity';
import type { CategoryGroup } from '../../entities/category-group.entity';
import { Household } from '../../entities/household.entity';
import type { Market } from '../../entities/market.entity';
import { User } from '../../entities/user.entity';
import { BillSource } from '../../types/bill-source.enum';
import { BillStatus } from '../../types/bill-status.enum';
import type { Currency } from '../../types/currency.enum';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import { MarketNameSource } from '../../types/market-name-source.enum';
import { ExchangeRateService } from '../exchange-rate';
import { MarketService } from '../market';
import { warmBillRates } from './bill-rates';
import type { ManualBatchRowErrorDto } from './dto/manual-batch-response.dto';
import { findLockedGroups } from './line-groups';
import {
  addRowLines,
  type BatchRefs,
  groupErrors,
  type LineSource,
  type LineTarget,
  loadBatchRefs,
  rowErrors,
  rowParts,
} from './manual-batch-lines';

/** A bank operation that becomes a bill (HAN-81). */
export interface BankExpense extends LineTarget {
  /** The decision its errors point at; null without one. */
  index: number | null;
  /** `YYYY-MM-DD` */
  bill_date: string;
  /** Positive, in `currency`. */
  amount: number;
  currency: Currency;
  /** The bank's text of a purchase; null for a transfer or a withdrawal. */
  merchant: string | null;
  /** The user's name of an expense without a shop. */
  name?: string;
  split?: (LineTarget & { amount: number })[];
  /** Whether a category the user chose becomes the shop's. */
  remember_category: boolean;
}

interface CheckedExpenses {
  refs: BatchRefs;
  groups: Map<string, CategoryGroup>;
  errors: ManualBatchRowErrorDto[];
}

type KnownShops = Awaited<ReturnType<MarketService['findByNames']>>;

/** Writes the bills of a bank statement, in the caller's transaction. */
@Injectable()
export class BankBillService {
  private readonly log = new Logger(BankBillService.name);

  constructor(
    private readonly markets: MarketService,
    private readonly exchangeRates: ExchangeRateService,
  ) {}

  /** Loads and locks what the expenses name; writes nothing and does not throw for a bad one. */
  async check(
    em: EntityManager,
    householdId: string,
    expenses: BankExpense[],
  ): Promise<CheckedExpenses> {
    const chosen = expenses.flatMap((expense) =>
      expense.index === null
        ? []
        : [{ index: expense.index, row: toSource(expense) }],
    );
    const refs = await loadBatchRefs(
      em,
      householdId,
      chosen.map(({ row }) => row),
    );
    const parts = chosen.flatMap(({ row, index }) =>
      rowParts(row, index, 'split'),
    );
    const groups = await findLockedGroups(
      em,
      householdId,
      parts.flatMap((p) => (p.group_id ? [p.group_id] : [])),
    );
    const errors = [
      ...chosen.flatMap(({ row, index }) =>
        rowErrors(row, index, refs, 'split'),
      ),
      ...groupErrors(parts, groups),
    ];
    return { refs, groups, errors };
  }

  /** One confirmed bill per expense, in their order, flushed. `checked` must have no errors. */
  async create(
    em: EntityManager,
    by: { householdId: string; userId: string },
    expenses: BankExpense[],
    checked: CheckedExpenses,
  ): Promise<Bill[]> {
    const { householdId } = by;
    const names = [
      ...new Set(
        expenses.flatMap(({ merchant }) =>
          merchant?.trim() ? [merchant] : [],
        ),
      ),
    ];
    // Read before anything is written: a category chosen for one operation
    // does not change the others of the same statement.
    const shops = await this.markets.findByNames(householdId, names, em);
    const remembered = await loadRemembered(em, householdId, shops);
    const found = {
      groups: checked.groups,
      refs: {
        categories: new Map([
          ...remembered.categories,
          ...checked.refs.categories,
        ]),
        subCats: new Map([...remembered.subCats, ...checked.refs.subCats]),
        markets: checked.refs.markets,
      },
    };

    const markets = await this.findMarkets(em, householdId, names);
    const bills = expenses.map((expense, position) => {
      const market = expense.merchant
        ? markets.get(expense.merchant)
        : undefined;
      const bill = new Bill();
      bill.household = em.getReference(Household, householdId);
      bill.created_by = em.getReference(User, by.userId);
      bill.source = BillSource.BANK;
      bill.status = BillStatus.CONFIRMED;
      bill.bill_date = expense.bill_date;
      bill.amount = expense.amount;
      bill.currency = expense.currency;
      bill.description = expense.name;
      if (market) bill.market = market;
      const row = Object.assign(
        toSource(expense),
        rememberedTarget(expense, shops, remembered),
      );
      row.note = noteOf(expense, row, market);
      addRowLines(bill, row, position, found);
      em.persist(bill);
      return bill;
    });
    await em.flush();

    await this.remember(
      em,
      householdId,
      latestChoices(expenses, bills),
      found.refs,
    );
    return bills;
  }

  /** After the commit; never throws. */
  saveRates(householdCurrency: Currency, bills: Bill[]): Promise<void> {
    return warmBillRates(
      { rates: this.exchangeRates, log: this.log },
      householdCurrency,
      bills,
      'a bank statement',
    );
  }

  /** The market of each bank text, new ones created; in name order (HAN-131). */
  private async findMarkets(
    em: EntityManager,
    householdId: string,
    names: string[],
  ): Promise<Map<string, Market>> {
    const markets = new Map<string, Market>();
    // The names are distinct, so no two compare equal.
    for (const name of names.toSorted((x, y) => (x < y ? -1 : 1))) {
      markets.set(
        name,
        await this.markets.findOrCreate(
          em,
          householdId,
          { name },
          MarketNameSource.BANK,
        ),
      );
    }
    return markets;
  }

  private async remember(
    em: EntityManager,
    householdId: string,
    choices: Map<string, LineTarget>,
    { subCats }: BatchRefs,
  ): Promise<void> {
    for (const [marketId, { category_id, sub_category_id }] of choices) {
      const subCat = subCats.get(sub_category_id ?? '');
      const categoryId = subCat?.category.id ?? category_id;
      if (!categoryId) continue;
      await this.markets.rememberCategory(em, {
        householdId,
        marketId,
        category_id: categoryId,
        sub_category_id: subCat?.id ?? null,
        source: MarketCategorySource.USER,
      });
    }
  }
}

/** The live categories the shops remember. */
function loadRemembered(
  em: EntityManager,
  householdId: string,
  shops: KnownShops,
): Promise<BatchRefs> {
  return loadBatchRefs(
    em,
    householdId,
    [...shops.values()].map(({ category }) => ({
      amount: 0,
      category_id: category?.category_id,
      sub_category_id: category?.sub_category_id ?? undefined,
    })),
  );
}

/**
 * The category each shop is to remember, by the market's id: the one the
 * user chose for its latest operation. `expenses` are in the order of the
 * statement, which settles one day.
 */
function latestChoices(
  expenses: BankExpense[],
  bills: Bill[],
): Map<string, BankExpense> {
  const latest = new Map<string, BankExpense>();
  for (const [position, expense] of expenses.entries()) {
    const market = bills[position]?.market;
    if (!market || !expense.remember_category) continue;
    if (expense.split || !choosesCategory(expense)) continue;
    const other = latest.get(market.id);
    if (!other || expense.bill_date >= other.bill_date) {
      latest.set(market.id, expense);
    }
  }
  return latest;
}

function toSource(expense: BankExpense): LineSource {
  return {
    amount: expense.amount,
    category_id: expense.category_id,
    sub_category_id: expense.sub_category_id,
    group_id: expense.group_id,
    parts: expense.split,
  };
}

function choosesCategory({
  category_id,
  sub_category_id,
}: LineTarget): boolean {
  return !!category_id || !!sub_category_id;
}

/** The shop's category for an expense the user chose none for, while it is live. */
function rememberedTarget(
  expense: BankExpense,
  shops: KnownShops,
  { categories, subCats }: BatchRefs,
): LineTarget {
  if (expense.split || choosesCategory(expense)) return {};
  const rule = shops.get(expense.merchant ?? '')?.category;
  if (!rule || !categories.has(rule.category_id)) return {};
  const subCat = subCats.get(rule.sub_category_id ?? '');
  return { category_id: rule.category_id, sub_category_id: subCat?.id };
}

/** The line's name, or nothing when its target names it. */
function noteOf(
  { name, split }: BankExpense,
  row: LineTarget,
  market: Market | undefined,
): string | undefined {
  if (name !== undefined) return name;
  if (split) return undefined;
  if (market) return market.name;
  // A purchase the bank printed no text for.
  return choosesCategory(row) || row.group_id ? undefined : '';
}
