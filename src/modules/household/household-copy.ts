import type { EntityManager } from '@mikro-orm/core';
import type { Currency } from '../../types/currency.enum';

export type CopiedTable =
  | 'categories'
  | 'sub_categories'
  | 'markets'
  | 'bills'
  | 'bill_sub_categories'
  | 'bill_duplicate_dismissals'
  | 'category_limits'
  | 'category_limit_carry_stops';

/**
 * Every column of each copied table, as the copy SQL lists them. An int spec
 * compares this with the schema, so a new column fails the build until it is
 * listed here (and copied or remapped below).
 */
export const COPIED_COLUMNS: Readonly<Record<CopiedTable, readonly string[]>> =
  {
    categories: [
      'id',
      'name',
      'description',
      'created_at',
      'updated_at',
      'deleted_at',
      'household_id',
    ],
    sub_categories: [
      'id',
      'name',
      'description',
      'created_at',
      'updated_at',
      'deleted_at',
      'category_id',
    ],
    markets: [
      'id',
      'name',
      'address',
      'city',
      'country',
      'created_at',
      'updated_at',
      'deleted_at',
      'household_id',
    ],
    bills: [
      'id',
      'description',
      'amount',
      'bill_date',
      'created_at',
      'updated_at',
      'deleted_at',
      'market_id',
      'currency',
      'status',
      'market_name_raw',
      'household_id',
      'created_by_user_id',
      'bill_date_inferred',
      'image_sha256',
      'ai_request_id',
      'confirmed_by_user_id',
      'confirmed_at',
      'duplicate_of_id',
      'fiscal_register_id',
      'fiscal_receipt_number',
      'purchase_time',
      'parse_error_code',
      'parse_error_message',
      'image_key',
      'source',
      'client_batch_id',
      'client_batch_index',
    ],
    bill_sub_categories: [
      'id',
      'bill_id',
      'sub_category_id',
      'product_count',
      'amount',
      'product_weight',
      'raw_name',
      'unit',
      'price_per_unit',
      'category_confidence',
      'category_reasoning',
      'category_id',
    ],
    bill_duplicate_dismissals: [
      'id',
      'household_id',
      'bill_id',
      'other_bill_id',
      'dismissed_by_user_id',
      'created_at',
    ],
    category_limits: [
      'id',
      'household_id',
      'category_id',
      'period_type',
      'amount',
      'currency',
      'effective_from',
      'effective_to',
      'created_by_id',
      'created_at',
      'updated_at',
    ],
    category_limit_carry_stops: [
      'id',
      'household_id',
      'category_id',
      'period_type',
      'period_start',
      'created_by_id',
      'created_at',
    ],
  };

/** Tables whose old id → new id map other tables join through. */
const MAPPED = ['categories', 'sub_categories', 'markets', 'bills'] as const;

/**
 * Fills every map in one statement, so all of them (and every copy made from
 * them) see one snapshot of the source: a bill committed meanwhile is in no
 * copy, never in some, nor without its new market. Sub-categories follow the
 * source's categories; `?` is the source household.
 */
const FILL_MAPS = `with
  c as (insert into map_categories (old_id, new_id)
    select id, gen_random_uuid() from categories where household_id = ?),
  sc as (insert into map_sub_categories (old_id, new_id)
    select id, gen_random_uuid() from sub_categories
    where category_id in (select id from categories where household_id = ?)),
  mk as (insert into map_markets (old_id, new_id)
    select id, gen_random_uuid() from markets where household_id = ?)
insert into map_bills (old_id, new_id)
  select id, gen_random_uuid() from bills
  where household_id = ? and deleted_at is null`;

interface TableCopy {
  /** `from` clause: source rows as `s`, joined to the maps they need. */
  from: string;
  /** Columns written from something other than `s.<column>`. */
  remap: Readonly<Record<string, string>>;
  /** Whether `from` filters by the source household (one `?`). */
  bySource?: true;
}

// `@new` is replaced by a placeholder for the new household id. Inner joins
// drop rows whose parent is not copied; left joins keep a null link null.
// A duplicate's `duplicate_of_id` always maps (live duplicates point at live
// bills): if it did not, the null would fail `bills_duplicate_of_check` and
// the transaction, instead of silently dropping the link.
const TABLE_COPIES: Readonly<Record<CopiedTable, TableCopy>> = {
  categories: {
    from: `categories s join map_categories m on m.old_id = s.id`,
    remap: { id: 'm.new_id', household_id: '@new' },
  },
  sub_categories: {
    from: `sub_categories s
      join map_sub_categories m on m.old_id = s.id
      join map_categories c on c.old_id = s.category_id`,
    remap: { id: 'm.new_id', category_id: 'c.new_id' },
  },
  markets: {
    from: `markets s join map_markets m on m.old_id = s.id`,
    remap: { id: 'm.new_id', household_id: '@new' },
  },
  bills: {
    from: `bills s
      join map_bills m on m.old_id = s.id
      left join map_markets mk on mk.old_id = s.market_id
      left join map_bills d on d.old_id = s.duplicate_of_id`,
    remap: {
      id: 'm.new_id',
      household_id: '@new',
      market_id: 'mk.new_id',
      duplicate_of_id: 'd.new_id',
    },
  },
  bill_sub_categories: {
    from: `bill_sub_categories s
      join map_bills b on b.old_id = s.bill_id
      left join map_categories c on c.old_id = s.category_id
      left join map_sub_categories sc on sc.old_id = s.sub_category_id`,
    remap: {
      id: 'gen_random_uuid()',
      bill_id: 'b.new_id',
      category_id: 'c.new_id',
      sub_category_id: 'sc.new_id',
    },
  },
  bill_duplicate_dismissals: {
    from: `bill_duplicate_dismissals s
      join map_bills a on a.old_id = s.bill_id
      join map_bills b on b.old_id = s.other_bill_id
      where s.household_id = ?`,
    remap: {
      id: 'gen_random_uuid()',
      household_id: '@new',
      bill_id: 'least(a.new_id, b.new_id)',
      other_bill_id: 'greatest(a.new_id, b.new_id)',
    },
    bySource: true,
  },
  category_limits: {
    from: `category_limits s
      join map_categories c on c.old_id = s.category_id
      where s.household_id = ?`,
    remap: {
      id: 'gen_random_uuid()',
      household_id: '@new',
      category_id: 'c.new_id',
    },
    bySource: true,
  },
  category_limit_carry_stops: {
    from: `category_limit_carry_stops s
      join map_categories c on c.old_id = s.category_id
      where s.household_id = ?`,
    remap: {
      id: 'gen_random_uuid()',
      household_id: '@new',
      category_id: 'c.new_id',
    },
    bySource: true,
  },
};

/** Insert order: parents before the rows that reference them. */
const COPY_ORDER: readonly CopiedTable[] = [
  'categories',
  'sub_categories',
  'markets',
  'bills',
  'bill_sub_categories',
  'bill_duplicate_dismissals',
  'category_limits',
  'category_limit_carry_stops',
];

/** `insert … select` for one table and its bound parameters. */
function copyStatement(
  table: CopiedTable,
  sourceId: string,
  newId: string,
): { query: string; params: string[] } {
  const spec = TABLE_COPIES[table];
  const params: string[] = [];
  const values = COPIED_COLUMNS[table].map((column) => {
    const expr = spec.remap[column] ?? `s.${column}`;
    if (expr !== '@new') return expr;
    params.push(newId);
    return '?::uuid';
  });
  if (spec.bySource) params.push(sourceId);
  return {
    query: `insert into ${table} (${COPIED_COLUMNS[table].join(', ')})
      select ${values.join(', ')} from ${spec.from}`,
    params,
  };
}

async function exec<T = unknown>(
  em: EntityManager,
  query: string,
  params: unknown[] = [],
): Promise<T[]> {
  return (await em
    .getConnection()
    .execute(query, params, 'all', em.getTransactionContext())) as T[];
}

/** Rows of a source household that every copy takes; see `buildCopyMaps`. */
export interface CopyMaps {
  readonly source: { id: string; name: string; currency: Currency };
}

/**
 * Picks, once, the rows of `source` that every copy takes: old id → new id
 * maps (temporary tables dropped on commit) for categories, sub-categories,
 * markets and bills. Categories, sub-categories and markets are taken with
 * their deleted rows (old bill lines may point at them), bills only live
 * ones. Runs inside the caller's transaction and takes no locks; a later
 * call replaces the maps, so use the result before building another.
 */
export async function buildCopyMaps(
  txEm: EntityManager,
  source: { id: string; name: string; currency: Currency },
): Promise<CopyMaps> {
  if (!txEm.isInTransaction()) {
    throw new Error('buildCopyMaps needs a transaction');
  }
  for (const table of MAPPED) {
    await exec(
      txEm,
      `create temp table if not exists map_${table}
         (old_id uuid primary key, new_id uuid not null) on commit drop`,
    );
    await exec(txEm, `truncate map_${table}`);
  }
  await exec(txEm, FILL_MAPS, [source.id, source.id, source.id, source.id]);
  return { source };
}

/**
 * Copies the rows picked by `maps` into a new household owned by `member`;
 * returns its id. Every link is remapped to the copy, with new ids drawn
 * for this copy, so it may run once per member on the same maps.
 */
export async function copyHouseholdForMember(
  txEm: EntityManager,
  maps: CopyMaps,
  member: { user_id: string; display_name: string | null },
): Promise<string> {
  if (!txEm.isInTransaction()) {
    throw new Error('copyHouseholdForMember needs a transaction');
  }
  const { id: sourceId, name, currency } = maps.source;
  const [created] = await exec<{ id: string }>(
    txEm,
    `insert into households (name, currency, created_by, copied_from_id)
     values (coalesce(nullif(trim(?::text), ''), ?), ?, ?, ?) returning id`,
    [member.display_name, name, currency, member.user_id, sourceId],
  );
  if (!created) throw new Error('household insert returned no row');
  const newId = created.id;
  await exec(
    txEm,
    `insert into household_members (household_id, user_id, role) values (?, ?, 'owner')`,
    [newId, member.user_id],
  );

  for (const table of MAPPED) {
    await exec(txEm, `update map_${table} set new_id = gen_random_uuid()`);
  }
  for (const table of COPY_ORDER) {
    const { query, params } = copyStatement(table, sourceId, newId);
    await exec(txEm, query, params);
  }
  return newId;
}
