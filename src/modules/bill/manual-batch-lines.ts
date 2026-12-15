import { BadRequestException } from '@nestjs/common';
import type { Bill } from '../../entities/bill.entity';
import { BillSubCategory } from '../../entities/bill-sub-category.entity';
import type { Category } from '../../entities/category.entity';
import type { CategoryGroup } from '../../entities/category-group.entity';
import type { Market } from '../../entities/market.entity';
import type { SubCategory } from '../../entities/sub-category.entity';
import { assignLineCategory } from './bill-lines';
import type { ManualBatchRowDto } from './dto/manual-batch.dto';
import type { ManualBatchRowErrorDto } from './dto/manual-batch-response.dto';

/** The rows' lines of a manual batch: a row, or each part of a split row. */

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
export interface BatchPart {
  index: number;
  field: string;
  sub_category_id?: string;
  category_id?: string;
  group_id?: string;
  amount: number;
  note?: string;
}

/** The lines a row becomes: one per part, or the row itself (HAN-175). */
export function rowParts(row: ManualBatchRowDto, index: number): BatchPart[] {
  const own = row.parts ?? [row];
  return own.map((p, j) => ({
    index,
    field: row.parts ? `parts.${String(j)}.` : '',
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
  row: ManualBatchRowDto,
  index: number,
  refs: BatchRefs,
): ManualBatchRowErrorDto[] {
  const errors: ManualBatchRowErrorDto[] = [];
  const fail = (field: string, message: string): void => {
    errors.push({ index, field, message });
  };
  for (const part of rowParts(row, index)) {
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
    fail('parts', 'Parts must sum to the amount');
  }
  if (row.market_id && !refs.markets.has(row.market_id)) {
    fail('market_id', 'Market not found');
  }
  return errors;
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
 * target's name).
 */
export function addRowLines(
  bill: Bill,
  row: ManualBatchRowDto,
  index: number,
  { refs, groups }: { refs: BatchRefs; groups: Map<string, CategoryGroup> },
): void {
  for (const [position, part] of rowParts(row, index).entries()) {
    const subCat = pick(refs.subCats, part.sub_category_id);
    const category = pick(refs.categories, part.category_id);
    const group = pick(groups, part.group_id);
    const target = subCat ?? category ?? group;
    if (!target) throw new Error('A batch line names no target');
    const line = new BillSubCategory();
    line.bill = bill;
    line.position = position;
    assignLineCategory(line, subCat, category);
    line.group = group;
    line.raw_name = part.note ?? row.note ?? target.name;
    line.product_count = 1;
    line.amount = part.amount;
    bill.billSubCategories.add(line);
  }
}
