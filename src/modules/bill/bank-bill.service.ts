import { Injectable, Logger } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import { Bill } from '../../entities/bill.entity';
import type { CategoryGroup } from '../../entities/category-group.entity';
import { Household } from '../../entities/household.entity';
import { Market } from '../../entities/market.entity';
import { User } from '../../entities/user.entity';
import { BillSource } from '../../types/bill-source.enum';
import { BillStatus } from '../../types/bill-status.enum';
import type { Currency } from '../../types/currency.enum';
import { MarketNameSource } from '../../types/market-name-source.enum';
import { ExchangeRateService } from '../exchange-rate';
import { MarketService } from '../market';
import {
  choosesCategory,
  findTargets,
  marketTargets,
  type MarketTarget,
} from './bank-bill-categories';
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
  /** Whether a category the user chose, or a suggestion taken, becomes the shop's. */
  remember_category: boolean;
  /** The user wants none: neither the rule nor the suggestion acts, and no suggestion is remembered for the shop. */
  no_category?: boolean;
  /** The shop of the bill this one replaces, over the one of `merchant`. */
  shop?: ReplacedShop;
  /** What the AI suggests for the shop; it acts when the shop remembers no live category. */
  suggested?: SuggestedTarget;
}

interface SuggestedTarget {
  category_id: string;
  sub_category_id?: string;
}

interface ReplacedShop {
  /** A live market, held by the caller. */
  market_id: string;
  /** What the shop of `merchant` remembers: the bill keeps that category. */
  category?: { category_id: string; sub_category_id: string | null } | null;
  /** The market has a live category of its own, which a suggestion leaves. */
  has_category: boolean;
}

/** Whose bills are written. */
interface BillsOf {
  householdId: string;
  userId: string;
  /** The bank's texts of purchases whose category the user refused, those without a bill too: their shops remember no suggestion. */
  refused?: string[];
}

interface CheckedExpenses {
  refs: BatchRefs;
  groups: Map<string, CategoryGroup>;
  errors: ManualBatchRowErrorDto[];
}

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
    by: BillsOf,
    expenses: BankExpense[],
    checked: CheckedExpenses,
  ): Promise<Bill[]> {
    const { householdId } = by;
    const names = shopTexts(expenses);
    // Read before anything is written: a category chosen for one operation
    // does not change the others of the same statement.
    const shops = await this.markets.findByNames(householdId, names, em);
    const { live, targets } = await findTargets(
      em,
      householdId,
      expenses,
      shops,
    );
    const found = {
      groups: checked.groups,
      refs: {
        categories: new Map([...live.categories, ...checked.refs.categories]),
        subCats: new Map([...live.subCats, ...checked.refs.subCats]),
        markets: checked.refs.markets,
      },
    };

    const markets = await this.findMarkets(em, householdId, expenses);
    const bills = expenses.map((expense, position) => {
      const market = markets.get(
        expense.shop?.market_id ?? expense.merchant ?? '',
      );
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
      const row = Object.assign(toSource(expense), targets[position]?.target);
      row.note = noteOf(expense, row, market);
      addRowLines(bill, row, position, found);
      em.persist(bill);
      return bill;
    });
    await em.flush();

    await this.remember(
      em,
      householdId,
      marketTargets(
        expenses,
        bills,
        targets,
        // Read after the shops are created: one may be new.
        await this.markets.findByNames(householdId, by.refused ?? [], em),
      ),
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

  /**
   * The market of each bank text, new ones created, in name order (HAN-131);
   * and those of the replaced bills, by id.
   */
  private async findMarkets(
    em: EntityManager,
    householdId: string,
    expenses: BankExpense[],
  ): Promise<Map<string, Market>> {
    const markets = new Map(await findReplacedMarkets(em, expenses));
    // The names are distinct, so no two compare equal.
    const names = shopTexts(expenses).toSorted((x, y) => (x < y ? -1 : 1));
    for (const name of names) {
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
    choices: MarketTarget[],
    { subCats }: BatchRefs,
  ): Promise<void> {
    for (const { marketId, source, target } of choices) {
      const { category_id, sub_category_id } = target;
      const subCat = subCats.get(sub_category_id ?? '');
      const categoryId = subCat?.category.id ?? category_id;
      if (!categoryId) continue;
      await this.markets.rememberCategory(em, {
        householdId,
        marketId,
        category_id: categoryId,
        sub_category_id: subCat?.id ?? null,
        source,
      });
    }
  }
}

/** The markets of the replaced bills, by id. */
async function findReplacedMarkets(
  em: EntityManager,
  expenses: BankExpense[],
): Promise<[string, Market][]> {
  const ids = expenses.flatMap(({ shop }) => shop?.market_id ?? []);
  if (ids.length === 0) return [];
  const markets = await em.find(Market, { id: { $in: ids } });
  return markets.map((market) => [market.id, market]);
}

/** The bank's texts that name the shop of an expense, each once. */
function shopTexts(expenses: BankExpense[]): string[] {
  return [
    ...new Set(
      expenses.flatMap(({ merchant, shop }) =>
        merchant?.trim() && !shop ? [merchant] : [],
      ),
    ),
  ];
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
