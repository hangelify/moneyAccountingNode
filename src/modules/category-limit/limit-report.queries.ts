import { EntityManager } from '@mikro-orm/core';
import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import {
  currencyFactorLateral,
  householdConversionJoin,
  lineTargetSql,
} from '../bill';
import type { CarryStop, ReportVersion, SpentRow } from './limit-report';
import type { LimitTarget } from './limit-target';

// SQL reads of the limits report (HAN-25), each in the caller's transaction.

// Start of the period of the report's type containing `b.bill_date`. Chosen
// by the enum in code, never built from input. `::timestamp` keeps the
// session time zone out of date_trunc.
const BUCKET: Record<LimitPeriodType, string> = {
  [LimitPeriodType.MONTHLY]: `date_trunc('month', b.bill_date::timestamp)::date`,
  [LimitPeriodType.QUARTERLY]: `date_trunc('quarter', b.bill_date::timestamp)::date`,
  [LimitPeriodType.YEARLY]: `date_trunc('year', b.bill_date::timestamp)::date`,
  [LimitPeriodType.SEMI_ANNUAL]: `make_date(extract(year from b.bill_date)::int,
                    CASE WHEN extract(month from b.bill_date) <= 6 THEN 1 ELSE 7 END, 1)`,
};

/** Length of a period of the type, as an SQL interval literal. */
const PERIOD_LENGTH: Record<LimitPeriodType, string> = {
  [LimitPeriodType.MONTHLY]: '1 month',
  [LimitPeriodType.QUARTERLY]: '3 months',
  [LimitPeriodType.SEMI_ANNUAL]: '6 months',
  [LimitPeriodType.YEARLY]: '1 year',
};

export interface VersionRow extends ReportVersion {
  name: string;
  archived: boolean;
}

/** What the report reads before any rate is needed. */
export interface Limits {
  versions: VersionRow[];
  stops: CarryStop[];
}

/** A base limit to convert: one chain period of a foreign-currency version. */
export interface BaseLimitKey {
  key: string;
  amount: string;
  currency: Currency;
  day: string;
}

/** Runs a read in the transaction of `tx`. */
const query = <T>(
  tx: EntityManager,
  sql: string,
  params: unknown[],
): Promise<T[]> =>
  tx
    .getConnection()
    .execute(sql, params, 'all', tx.getTransactionContext()) as Promise<T[]>;

/** Postgres array literal of plain values (no quotes or backslashes). */
const pgArray = (values: string[]): string =>
  '{' + values.map((v) => '"' + v + '"').join(',') + '}';

/** `'group:<id>'` when `group_id` of `alias` is set, else `'category:<id>'`. */
const targetKeySql = (alias: string): string =>
  `CASE WHEN ${alias}.group_id IS NOT NULL THEN 'group:' || ${alias}.group_id
        ELSE 'category:' || ${alias}.category_id END`;

/**
 * Versions of all types starting on or before `end` with the name of their
 * category or group (the one starting on `end` gives `carries_to`), and the
 * "do not carry over" marks of all types up to `start`. Limits of deleted
 * groups are left out: the report never shows those groups (HAN-197).
 */
export async function readLimits(
  tx: EntityManager,
  householdId: string,
  range: { start: string; end: string },
): Promise<Limits> {
  const { start, end } = range;
  const versions = await query<Omit<VersionRow, 'target'> & { target: string }>(
    tx,
    `SELECT cl.id, ${targetKeySql('cl')} AS target,
            cl.amount::text AS amount, cl.currency,
            cl.effective_from::text AS effective_from,
            cl.effective_to::text AS effective_to, cl.period_type,
            coalesce(c.name, g.name) AS name,
            (c.deleted_at IS NOT NULL) AS archived
     FROM   category_limits cl
     LEFT   JOIN categories c ON c.id = cl.category_id
     LEFT   JOIN category_groups g ON g.id = cl.group_id
     WHERE  cl.household_id = ? AND cl.effective_from <= ?
       AND  (cl.group_id IS NULL OR g.deleted_at IS NULL)`,
    [householdId, end],
  );
  const stops = await query<Omit<CarryStop, 'target'> & { target: string }>(
    tx,
    `SELECT ${targetKeySql('s')} AS target,
            s.period_start::text AS period_start, s.period_type
     FROM   category_limit_carry_stops s
     WHERE  s.household_id = ? AND s.period_start <= ?`,
    [householdId, start],
  );
  return {
    versions: versions.map((v) => ({ ...v, target: targetOf(v.target) })),
    stops: stops.map((st) => ({ ...st, target: targetOf(st.target) })),
  };
}

/** The limit target of a key that names one. */
function targetOf(key: string): LimitTarget {
  const target = parseTargetKey(key);
  if (!target) throw new Error('A limit with no target');
  return target;
}

/** The limit target of a `lineTargetSql` key; null for "other". */
function parseTargetKey(key: string | null): LimitTarget | null {
  if (key === null) return null;
  const [type, id] = key.split(':');
  if ((type === 'category' || type === 'group') && id) return { type, id };
  throw new Error(`Unknown limit target ${key}`);
}

/** The household currency, read in the transaction of `tx`. */
export async function readCurrency(
  tx: EntityManager,
  householdId: string,
): Promise<Currency> {
  const [row] = await query<{ currency: Currency }>(
    tx,
    `SELECT currency FROM households WHERE id = ?`,
    [householdId],
  );
  if (!row) throw new Error(`Household ${householdId} not found`);
  return row.currency;
}

/** Each foreign base limit converted at the rate of its day, in one query. */
export async function convertBaseLimits(
  tx: EntityManager,
  scope: { source: string; householdId: string },
  keys: BaseLimitKey[],
): Promise<Map<string, string | null>> {
  if (keys.length === 0) return new Map();
  const rows = await query<{ key: string; value: string | null }>(
    tx,
    `SELECT k.key, ROUND(k.amount * f.factor, 2)::text AS value
     FROM   unnest(?::text[], ?::numeric[], ?::currency_enum[], ?::date[])
              AS k(key, amount, currency, day)
     JOIN   households h ON h.id = ?
     ${currencyFactorLateral('k.currency', 'h.currency', 'k.day', 'f')}`,
    [
      pgArray(keys.map((k) => k.key)),
      pgArray(keys.map((k) => k.amount)),
      pgArray(keys.map((k) => k.currency)),
      pgArray(keys.map((k) => k.day)),
      scope.householdId,
      scope.source,
      scope.source,
    ],
  );
  return new Map(rows.map((r) => [r.key, r.value]));
}

/**
 * Converted spending per (limit target, category, sub-category, period of
 * `type`) in `[start, end)`, rounded per sub-category as the spending
 * breakdown does, with the number of lines that had no rate. The target of a
 * line is that of its own period of `type` (HAN-196). Lines are summed first
 * by what the target depends on (period, manual group, category), so the
 * rule runs once per sum, not per line (HAN-197); rounding stays outside.
 * Each row is tagged with `type`.
 */
export async function fetchSpent(
  tx: EntityManager,
  scope: { source: string; householdId: string; type: LimitPeriodType },
  range: { start: string; end: string },
): Promise<SpentRow[]> {
  const bucket = BUCKET[scope.type];
  const target = lineTargetSql('s', scope.householdId, {
    from: { sql: 's.bucket', params: [] },
    to: {
      sql: `(s.bucket + interval '${PERIOD_LENGTH[scope.type]}')::date`,
      params: [],
    },
  });
  const rows = await query<
    Omit<SpentRow, 'period_type' | 'target'> & { target: string | null }
  >(
    tx,
    `SELECT ${target.sql} AS target,
            s.category_id, c.name AS category_name,
            (c.deleted_at IS NOT NULL) AS category_archived,
            s.bucket::text AS bucket,
            COALESCE(ROUND(SUM(s.raw), 2), 0)::text AS total,
            SUM(s.unconverted)::int AS unconverted_lines
     FROM  (SELECT ${bucket} AS bucket, l.group_id, l.category_id,
                   l.sub_category_id,
                   SUM(l.amount * fx.factor) AS raw,
                   COUNT(*) FILTER (WHERE fx.factor IS NULL) AS unconverted
            FROM   bills b
            ${householdConversionJoin('b')}
            JOIN   bill_sub_categories l ON l.bill_id = b.id
            WHERE  b.household_id = ?
              AND  b.status = 'confirmed'
              AND  b.deleted_at IS NULL
              AND  b.bill_date >= ?
              AND  b.bill_date <  ?
            GROUP  BY 1, 2, 3, 4) s
     LEFT JOIN categories c ON c.id = s.category_id
     GROUP  BY 1, s.category_id, s.sub_category_id, s.bucket,
               c.name, c.deleted_at`,
    [
      ...target.params,
      scope.source,
      scope.source,
      scope.householdId,
      range.start,
      range.end,
    ],
  );
  return rows.map((r) => ({
    ...r,
    target: parseTargetKey(r.target),
    period_type: scope.type,
  }));
}
