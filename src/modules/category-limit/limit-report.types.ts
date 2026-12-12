import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import type { UnconvertedDto } from '../bill';
import type { LimitPeriodRef } from './limit-chain';
import type { NamedLimitTarget } from './limit-target';

// What the limits report answers (HAN-25, HAN-197): rows of category and
// group limits of one period.

/** The figures of a limit's row, the same for a category and a group. */
export interface LimitRowFigures {
  limit_id: string;
  limit_amount: number;
  limit_currency: Currency;
  base_limit: number | null;
  carried_in: number;
  limit: number | null;
  spent: number;
  remaining: number | null;
  percent: number | null;
  carry_over: boolean;
  carry_incomplete: boolean;
  unconverted_lines: number;
  /** Period the remainder would carry into, ignoring `carry_over`. */
  carries_to: LimitPeriodRef | null;
  /** Period `carried_in` came from; null at the chain start. */
  carried_from: LimitPeriodRef | null;
}

export interface LimitReportCategory extends LimitRowFigures {
  category_id: string;
  category_name: string;
  category_archived: boolean;
  target: NamedLimitTarget;
}

/** Spending of a group in the report period on one category of its lines. */
export interface LimitReportGroupCategory {
  /** Null for lines without a category. */
  category_id: string | null;
  category_name: string | null;
  category_archived: boolean;
  spent: number;
  unconverted_lines: number;
}

export interface LimitReportGroup extends LimitRowFigures {
  target: NamedLimitTarget;
  /** By spent descending, then name; lines without a category last. */
  categories: LimitReportGroupCategory[];
}

export interface LimitReportTotal {
  base_limit: number;
  carried_in: number;
  limit: number;
  spent: number;
  remaining: number;
  percent: number | null;
}

export interface LimitReport {
  period_type: LimitPeriodType;
  start: string;
  end: string;
  currency: Currency;
  categories: LimitReportCategory[];
  groups: LimitReportGroup[];
  total: LimitReportTotal;
  other_spent: number;
  unconverted: UnconvertedDto[];
}
