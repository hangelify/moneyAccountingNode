export type CopiedTable =
  | 'category_groups'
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
 * listed here (and copied or remapped in household-copy.ts).
 */
export const COPIED_COLUMNS: Readonly<Record<CopiedTable, readonly string[]>> =
  {
    category_groups: [
      'id',
      'household_id',
      'name',
      'sort_order',
      'template_key',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
    categories: [
      'id',
      'name',
      'description',
      'created_at',
      'updated_at',
      'deleted_at',
      'household_id',
      'group_id',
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
      'group_id',
      'position',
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
      'group_id',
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
      'group_id',
      'period_type',
      'period_start',
      'created_by_id',
      'created_at',
    ],
  };
