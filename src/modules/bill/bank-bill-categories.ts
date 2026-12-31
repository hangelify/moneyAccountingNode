import type { EntityManager } from '@mikro-orm/core';
import type { Bill } from '../../entities/bill.entity';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import type { MarketService } from '../market';
import type { BankExpense } from './bank-bill.service';
import {
  type BatchRefs,
  type LineTarget,
  liveTarget,
  loadBatchRefs,
} from './manual-batch-lines';

type KnownShops = Awaited<ReturnType<MarketService['findByNames']>>;

/** The category of an expense; `source` when its shop may remember it anew. */
interface ExpenseTarget {
  target: LineTarget;
  source?: MarketCategorySource;
}

/** What a market is to remember. */
export interface MarketTarget {
  marketId: string;
  source: MarketCategorySource;
  target: LineTarget;
}

/**
 * The category each expense gets, in their order: the user's choice, else the
 * live one the shop remembers, else the live one the AI suggests (HAN-79).
 * `live` holds what the last two name.
 */
export async function findTargets(
  em: EntityManager,
  householdId: string,
  expenses: BankExpense[],
  shops: KnownShops,
): Promise<{ live: BatchRefs; targets: ExpenseTarget[] }> {
  const live = await loadBatchRefs(
    em,
    householdId,
    [
      ...[...shops.values()].map(({ category }) => category),
      ...expenses.flatMap(({ suggested, shop }) => [suggested, shop?.category]),
    ].map((target) => ({
      amount: 0,
      category_id: target?.category_id,
      sub_category_id: target?.sub_category_id ?? undefined,
    })),
  );
  return {
    live,
    targets: expenses.map((expense) => targetOf(expense, shops, live)),
  };
}

function targetOf(
  expense: BankExpense,
  shops: KnownShops,
  live: BatchRefs,
): ExpenseTarget {
  // The parts of a split have their own.
  if (expense.split || expense.no_category) return { target: {} };
  if (choosesCategory(expense)) {
    const { category_id, sub_category_id } = expense;
    return {
      target: { category_id, sub_category_id },
      source: MarketCategorySource.USER,
    };
  }
  const { shop } = expense;
  const remembered = shop ?? shops.get(expense.merchant ?? '');
  const rule = liveTarget(remembered?.category, live);
  if (rule) return { target: rule };
  const suggestion = liveTarget(expense.suggested, live);
  // Made for the bank's name, so it is no rule for the shop of another bill.
  if (suggestion && shop) return { target: suggestion };
  return suggestion
    ? { target: suggestion, source: MarketCategorySource.AI }
    : { target: {} };
}

/**
 * The categories the markets are to remember, the user's first: a suggestion
 * does not replace a user's choice. A market with a refused suggestion
 * remembers no suggestion; `refused` holds the shops of refusals, those of
 * purchases that became no bill too.
 */
export function marketTargets(
  expenses: BankExpense[],
  bills: Bill[],
  targets: ExpenseTarget[],
  refused: KnownShops,
): MarketTarget[] {
  const refusing = new Set([
    ...[...refused.values()].map(({ market_id }) => market_id),
    ...expenses.flatMap(({ no_category }, position) =>
      no_category ? [bills[position]?.market?.id] : [],
    ),
  ]);
  const latestOf = (source: MarketCategorySource): MarketTarget[] =>
    latestTargets(
      expenses,
      bills,
      targets.map((chosen) => (chosen.source === source ? chosen : undefined)),
    ).map(([marketId, target]) => ({ marketId, source, target }));
  return [
    ...latestOf(MarketCategorySource.USER),
    ...latestOf(MarketCategorySource.AI).filter(
      ({ marketId }) => !refusing.has(marketId),
    ),
  ];
}

/**
 * The target of each market's latest operation among those that have one, by
 * the market's id. `expenses` are in the order of the statement, which
 * settles one day.
 */
function latestTargets(
  expenses: BankExpense[],
  bills: Bill[],
  targets: (ExpenseTarget | undefined)[],
): [string, LineTarget][] {
  const latest = new Map<string, { day: string; target: LineTarget }>();
  for (const [
    position,
    { bill_date, remember_category },
  ] of expenses.entries()) {
    const market = bills[position]?.market;
    const target = targets[position]?.target;
    if (!market || !target || !remember_category) continue;
    const other = latest.get(market.id);
    if (!other || bill_date >= other.day) {
      latest.set(market.id, { day: bill_date, target });
    }
  }
  return [...latest].map(([id, { target }]) => [id, target]);
}

export function choosesCategory({
  category_id,
  sub_category_id,
}: LineTarget): boolean {
  return !!category_id || !!sub_category_id;
}
