import { BadRequestException } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import type { Bill } from '../../entities/bill.entity';
import { BillSubCategory } from '../../entities/bill-sub-category.entity';
import { Category } from '../../entities/category.entity';
import type { CategoryGroup } from '../../entities/category-group.entity';
import { Market } from '../../entities/market.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { assignLineCategory } from './bill-lines';
import type { ManualBatchRowErrorDto } from './dto/manual-batch-response.dto';

/**
 * The lines of rows that become bills, a manual batch's (HAN-48) or a bank
 * statement's (HAN-81): a row, or each part of a split row.
 */

export interface LineTarget {
  sub_category_id?: string;
  category_id?: string;
  group_id?: string;
}

/** What a row says about its lines; a `ManualBatchRowDto` fits. */
export interface LineSource extends LineTarget {
  amount: number;
  parts?: (LineTarget & { amount: number; note?: string })[];
  note?: string;
  market_id?: string;
}

/** The request's name of the parts, for error fields. */
type PartsField = 'parts' | 'split';

/** What the rows of a checked batch name, by id. */
export interface BatchRefs {
  categories: Map<string, Category>;
  subCats: Map<string, SubCategory>;
  markets: Map<string, Market>;
}

/**
 * One line to write: a part of a split row, or a whole row without parts.
 * `field` prefixes the line's error fields: '' for a row, 'parts.<j>.' for a
 * part.
 */
export interface BatchPart extends LineTarget {
  index: number;
  field: string;
  amount: number;
  note?: string;
}

/** The lines a row becomes: one per part, or the row itself (HAN-175). */
export function rowParts(
  row: LineSource,
  index: number,
  partsField: PartsField = 'parts',
): BatchPart[] {
  const own = row.parts ?? [row];
  return own.map((p, j) => ({
    index,
    field: row.parts ? `${partsField}.${String(j)}.` : '',
    sub_category_id: p.sub_category_id,
    category_id: p.category_id,
    group_id: p.group_id,
    amount: p.amount,
    note: p.note,
  }));
}

const cents = (amount: number): number => Math.round(amount * 100);

/**
 * What is wrong with a row, given what the batch's ids name: its lines'
 * categories and sub-categories, the sum of its parts, its market. Groups are
 * checked under their lock in the write (`groupErrors`).
 */
export function rowErrors(
  row: LineSource,
  index: number,
  refs: BatchRefs,
  partsField: PartsField = 'parts',
): ManualBatchRowErrorDto[] {
  const errors: ManualBatchRowErrorDto[] = [];
  const fail = (field: string, message: string): void => {
    errors.push({ index, field, message });
  };
  for (const part of rowParts(row, index, partsField)) {
    if (part.category_id && !refs.categories.has(part.category_id)) {
      fail(`${part.field}category_id`, 'Category not found');
    }
    if (!part.sub_category_id) continue;
    const subCat = refs.subCats.get(part.sub_category_id);
    if (!subCat) {
      fail(`${part.field}sub_category_id`, 'Sub-category not found');
    } else if (part.category_id && subCat.category.id !== part.category_id) {
      fail(
        `${part.field}sub_category_id`,
        'Sub-category is not in this category',
      );
    }
  }
  if (
    row.parts &&
    cents(row.amount) !== row.parts.reduce((sum, p) => sum + cents(p.amount), 0)
  ) {
    fail(partsField, 'Parts must sum to the amount');
  }
  if (row.market_id && !refs.markets.has(row.market_id)) {
    fail('market_id', 'Market not found');
  }
  return errors;
}

/** The live categories, sub-categories (with their category) and markets the rows name. */
export async function loadBatchRefs(
  em: EntityManager,
  householdId: string,
  rows: LineSource[],
): Promise<BatchRefs> {
  const parts = rows.flatMap((row, index) => rowParts(row, index));
  const ids = <T>(items: T[], pick: (x: T) => string | undefined): string[] => [
    ...new Set(items.map(pick).filter((v): v is string => !!v)),
  ];
  const categoryIds = ids(parts, (p) => p.category_id);
  const subCatIds = ids(parts, (p) => p.sub_category_id);
  const marketIds = ids(rows, (r) => r.market_id);

  return {
    categories: new Map(
      (categoryIds.length
        ? await em.find(Category, {
            id: { $in: categoryIds },
            household: householdId,
            deleted_at: null,
          })
        : []
      ).map((c) => [c.id, c]),
    ),
    subCats: new Map(
      (subCatIds.length
        ? await em.find(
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
        ? await em.find(Market, {
            id: { $in: marketIds },
            household: householdId,
            deleted_at: null,
          })
        : []
      ).map((m) => [m.id, m]),
    ),
  };
}

/**
 * A remembered or suggested target while it is live; its sub-category only
 * when it is of this category. Null when the category is gone.
 */
export function liveTarget(
  target:
    | { category_id: string; sub_category_id?: string | null }
    | null
    | undefined,
  { categories, subCats }: Pick<BatchRefs, 'categories' | 'subCats'>,
): { category_id: string; sub_category_id?: string } | null {
  if (!target || !categories.has(target.category_id)) return null;
  const { category_id } = target;
  const subCat = subCats.get(target.sub_category_id ?? '');
  return {
    category_id,
    sub_category_id:
      subCat?.category.id === category_id ? subCat.id : undefined,
  };
}

/** The lines naming a group that is not among the locked `groups`. */
export function groupErrors(
  parts: BatchPart[],
  groups: Map<string, CategoryGroup>,
): ManualBatchRowErrorDto[] {
  return parts
    .filter((p) => p.group_id && !groups.has(p.group_id))
    .map((p) => ({
      index: p.index,
      field: `${p.field}group_id`,
      message: 'Category group not found',
    }));
}

/** The batch's 400: every bad row and field. */
export function rejectRows(errors: ManualBatchRowErrorDto[]): never {
  throw new BadRequestException({
    statusCode: 400,
    message: 'Some rows are invalid',
    errors,
  });
}

function pick<T>(found: Map<string, T>, id: string | undefined): T | null {
  if (!id) return null;
  const value = found.get(id);
  if (!value) throw new Error(`${id} was not checked for the batch`);
  return value;
}

/**
 * Adds the row's lines to its bill: one per part, each with its target, its
 * manual group and its name (the part's note, the row's note, else the
 * target's name). A line needs a target or a note.
 */
export function addRowLines(
  bill: Bill,
  row: LineSource,
  index: number,
  { refs, groups }: { refs: BatchRefs; groups: Map<string, CategoryGroup> },
): void {
  for (const [position, part] of rowParts(row, index).entries()) {
    const subCat = pick(refs.subCats, part.sub_category_id);
    const category = pick(refs.categories, part.category_id);
    const group = pick(groups, part.group_id);
    const name = part.note ?? row.note ?? (subCat ?? category ?? group)?.name;
    if (name === undefined) throw new Error('A line has no target and no note');
    const line = new BillSubCategory();
    line.bill = bill;
    line.position = position;
    assignLineCategory(line, subCat, category);
    line.group = group;
    line.raw_name = name;
    line.product_count = 1;
    line.amount = part.amount;
    bill.billSubCategories.add(line);
  }
}
