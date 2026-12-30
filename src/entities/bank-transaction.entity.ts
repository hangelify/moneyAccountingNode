import type { Rel } from '@mikro-orm/core';
import {
  Check,
  Entity,
  Enum,
  Index,
  ManyToOne,
  Property,
  Unique,
} from '@mikro-orm/decorators/legacy';
import { BaseEntity } from './base.entity';
import { BankImport } from './bank-import.entity';
import { Bill } from './bill.entity';
import { Category } from './category.entity';
import { Household } from './household.entity';
import { SubCategory } from './sub-category.entity';
import { BankTransactionStatus } from '../types/bank-transaction-status.enum';
import { BankTransactionType } from '../types/bank-transaction-type.enum';
import { Currency } from '../types/currency.enum';

/** Both unique indexes that keep one transaction from becoming two bills. */
export const BANK_TRANSACTIONS_FINGERPRINT_UNIQUE =
  'bank_transactions_household_fingerprint_unique';
export const BANK_TRANSACTIONS_BANK_TX_ID_UNIQUE =
  'bank_transactions_household_bank_tx_id_unique';

/** One row of an imported bank statement (HAN-66). */
@Entity({ tableName: 'bank_transactions' })
@Unique({
  name: 'bank_transactions_import_row_unique',
  properties: ['import', 'row_index'],
})
@Index({
  name: 'bank_transactions_household_date_index',
  properties: ['household', 'operation_date'],
})
@Index({
  name: 'bank_transactions_bill_id_index',
  expression:
    'create index "bank_transactions_bill_id_index" on "bank_transactions" ("bill_id") where "bill_id" is not null',
})
// One transaction, one bill (HAN-67). Only rows that became a bill count: a
// preview, a skipped row or a copy marked already_imported may repeat the key.
@Index({
  name: BANK_TRANSACTIONS_FINGERPRINT_UNIQUE,
  expression: `create unique index "${BANK_TRANSACTIONS_FINGERPRINT_UNIQUE}" on "bank_transactions" ("household_id", "fingerprint") where "bank_tx_id" is null and "status" in ('created', 'linked')`,
})
@Index({
  name: BANK_TRANSACTIONS_BANK_TX_ID_UNIQUE,
  expression: `create unique index "${BANK_TRANSACTIONS_BANK_TX_ID_UNIQUE}" on "bank_transactions" ("household_id", "bank_tx_id") where "bank_tx_id" is not null and "status" in ('created', 'linked')`,
})
@Index({
  name: 'bank_transactions_duplicate_of_id_index',
  expression:
    'create index "bank_transactions_duplicate_of_id_index" on "bank_transactions" ("duplicate_of_id") where "duplicate_of_id" is not null',
})
@Check({
  name: 'bank_transactions_account_mask_check',
  expression: 'char_length(account_mask) <= 4',
})
@Check({
  name: 'bank_transactions_fingerprint_check',
  expression: 'char_length(fingerprint) = 64',
})
@Check({
  name: 'bank_transactions_original_check',
  expression: `((original_amount is null) = (original_currency is null)) and original_amount <> 'NaN'::numeric`,
})
// Numeric columns accept NaN, which passes `<> 0` and `>= 0`.
@Check({
  name: 'bank_transactions_amount_check',
  expression: `amount <> 0 and amount <> 'NaN'::numeric`,
})
@Check({
  name: 'bank_transactions_fee_check',
  expression: `fee >= 0 and fee <> 'NaN'::numeric`,
})
@Check({
  name: 'bank_transactions_balance_after_check',
  expression: `balance_after <> 'NaN'::numeric`,
})
@Check({
  name: 'bank_transactions_row_index_check',
  expression: 'row_index >= 0',
})
@Check({
  name: 'bank_transactions_category_check',
  expression:
    'category_confidence between 0 and 1 and (category_id is null or category_confidence is not null) and (sub_category_id is null or category_id is not null)',
})
export class BankTransaction extends BaseEntity {
  /** The household the statement was imported into, always its import's. */
  @ManyToOne(() => Household, {
    nullable: false,
    deleteRule: 'cascade',
    updateRule: 'no action',
    foreignKeyName: 'bank_transactions_household_id_fkey',
  })
  household!: Rel<Household>;

  @ManyToOne(() => BankImport, {
    nullable: false,
    fieldName: 'import_id',
    createForeignKeyConstraint: false,
  })
  import!: Rel<BankImport>;

  /**
   * Schema only: the foreign key that keeps a transaction in the household of
   * its import. Use `import`; never read, filter by or assign this one: an
   * assignment does change import_id, and filters by it fail. It cannot be the
   * only relation, as `{ import: entity }` would then silently find nothing.
   */
  @ManyToOne(() => BankImport, {
    nullable: true,
    hidden: true,
    lazy: true,
    joinColumns: ['import_id', 'household_id'],
    referencedColumnNames: ['id', 'household_id'],
    ownColumns: [],
    columnTypes: ['uuid', 'uuid'],
    deleteRule: 'cascade',
    updateRule: 'no action',
    foreignKeyName: 'bank_transactions_import_household_fkey',
  })
  import_scope?: Rel<BankImport>;

  /** 0-based order in the statement. */
  @Property({ type: 'bigint', runtimeType: 'number', nullable: false })
  row_index!: number;

  /** Last 4 characters of the account or card number, never more. */
  @Property({ type: 'text', nullable: true })
  account_mask?: string | null;

  /** `YYYY-MM-DD`; the `date` column has no time or timezone. */
  @Property({ type: 'date', runtimeType: 'string', nullable: false })
  operation_date!: string;

  /** `YYYY-MM-DD`, when the bank processed it. */
  @Property({ type: 'date', runtimeType: 'string', nullable: true })
  booking_date?: string | null;

  /** What the account was charged (negative) or credited (positive). */
  @Property({
    type: 'decimal',
    runtimeType: 'string',
    precision: 19,
    scale: 2,
    nullable: false,
  })
  amount!: string;

  @Enum({
    items: () => Currency,
    type: 'enum',
    nativeEnumName: 'currency_enum',
    nullable: false,
  })
  currency!: Currency;

  /** The signed amount in the currency of the purchase. */
  @Property({
    type: 'decimal',
    runtimeType: 'string',
    precision: 19,
    scale: 2,
    nullable: true,
  })
  original_amount?: string | null;

  @Enum({
    items: () => Currency,
    type: 'enum',
    nativeEnumName: 'currency_enum',
    nullable: true,
  })
  original_currency?: Currency | null;

  /** The bank's fee; maib already includes it in the amount. */
  @Property({
    type: 'decimal',
    runtimeType: 'string',
    precision: 19,
    scale: 2,
    nullable: true,
  })
  fee?: string | null;

  /**
   * Account balance after the transaction; shows gaps between statements.
   * RetentionService clears it some time after the import is confirmed.
   */
  @Property({
    type: 'decimal',
    runtimeType: 'string',
    precision: 19,
    scale: 2,
    nullable: true,
  })
  balance_after?: string | null;

  /**
   * As printed by the bank; may name a person, so RetentionService empties it
   * for anything but an expense some time after the import is confirmed.
   */
  @Property({ type: 'text', nullable: false })
  raw_merchant!: string;

  /**
   * As printed by the bank; may name a person, so RetentionService clears it
   * some time after the import is confirmed.
   */
  @Property({ type: 'text', nullable: true })
  raw_description?: string | null;

  /** The bank's own id of the transaction, when it gives one. */
  @Property({ type: 'text', nullable: true })
  bank_tx_id?: string | null;

  /** sha256 (hex) that recognizes the transaction in another statement. */
  @Property({ type: 'text', nullable: false })
  fingerprint!: string;

  @Enum({
    items: () => BankTransactionType,
    type: 'enum',
    nativeEnumName: 'bank_transaction_type',
    nullable: false,
  })
  type!: BankTransactionType;

  @Enum({
    items: () => BankTransactionStatus,
    type: 'enum',
    nativeEnumName: 'bank_transaction_status',
    nullable: false,
    default: BankTransactionStatus.NEW,
  })
  status: BankTransactionStatus = BankTransactionStatus.NEW;

  /**
   * The bill created from it or linked to it. The bill may have been moved to
   * another household since; a purged bill leaves null here.
   */
  @ManyToOne(() => Bill, {
    nullable: true,
    deleteRule: 'set null',
    updateRule: 'no action',
    foreignKeyName: 'bank_transactions_bill_id_fkey',
  })
  bill?: Rel<Bill> | null;

  /** The same transaction in an earlier, confirmed import. */
  @ManyToOne(() => BankTransaction, {
    nullable: true,
    fieldName: 'duplicate_of_id',
    deleteRule: 'set null',
    updateRule: 'no action',
    foreignKeyName: 'bank_transactions_duplicate_of_id_fkey',
  })
  duplicate_of?: Rel<BankTransaction> | null;

  /** What the AI suggests until the import is confirmed (HAN-79). It may be deleted by now. */
  @ManyToOne(() => Category, {
    nullable: true,
    deleteRule: 'no action',
    updateRule: 'no action',
    foreignKeyName: 'bank_transactions_category_id_fkey',
  })
  category?: Rel<Category> | null;

  @ManyToOne(() => SubCategory, {
    nullable: true,
    deleteRule: 'no action',
    updateRule: 'no action',
    foreignKeyName: 'bank_transactions_sub_category_id_fkey',
  })
  sub_category?: Rel<SubCategory> | null;

  /** 0 to 1. Not null once the AI was asked about the row, also when it has no category. */
  @Property({
    type: 'decimal',
    runtimeType: 'number',
    precision: 5,
    scale: 4,
    nullable: true,
  })
  category_confidence?: number | null;
}
