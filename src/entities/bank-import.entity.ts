import { Collection, type Rel } from '@mikro-orm/core';
import {
  Check,
  Entity,
  Enum,
  Index,
  ManyToOne,
  OneToMany,
  Property,
  Unique,
} from '@mikro-orm/decorators/legacy';
import { BaseEntity } from './base.entity';
import { BankTransaction } from './bank-transaction.entity';
import { Household } from './household.entity';
import { User } from './user.entity';
import { BankCode } from '../types/bank-code.enum';
import { BankImportErrorCode } from '../types/bank-import-error.enum';
import { BankImportStatus } from '../types/bank-import-status.enum';
import { BankStatementFormat } from '../types/bank-statement-format.enum';
import type { StatementWarning } from '../types/bank-statement-warning';

/** Refuses the file of an import that is under way or confirmed (HAN-68). */
export const BANK_IMPORTS_FILE_UNIQUE = 'bank_imports_household_file_unique';

/**
 * One uploaded bank statement (HAN-66). The file itself is never stored, only
 * its hash and the rows read from it.
 */
@Entity({ tableName: 'bank_imports' })
// Target of the foreign key that keeps a transaction in its import's household.
@Unique({
  name: 'bank_imports_id_household_unique',
  properties: ['id', 'household'],
})
// A household's imports, newest first.
@Index({
  name: 'bank_imports_household_created_index',
  expression:
    'create index "bank_imports_household_created_index" on "bank_imports" ("household_id", "created_at" desc)',
})
@Index({
  name: BANK_IMPORTS_FILE_UNIQUE,
  expression: `create unique index "${BANK_IMPORTS_FILE_UNIQUE}" on "bank_imports" ("household_id", "file_sha256") where "status" not in ('cancelled', 'failed')`,
})
@Index({
  name: 'bank_imports_created_by_user_id_index',
  properties: ['created_by'],
})
@Check({
  name: 'bank_imports_file_sha256_check',
  expression: 'char_length(file_sha256) = 64',
})
@Check({
  name: 'bank_imports_error_code_check',
  expression: `(status::text = 'failed') = (error_code is not null)`,
})
@Check({
  name: 'bank_imports_confirmed_at_check',
  expression: `(status::text = 'confirmed') = (confirmed_at is not null)`,
})
@Check({
  name: 'bank_imports_bank_check',
  expression: `bank is not null or status::text not in ('pending', 'confirmed')`,
})
export class BankImport extends BaseEntity {
  @ManyToOne(() => Household, {
    nullable: false,
    deleteRule: 'cascade',
    updateRule: 'no action',
    foreignKeyName: 'bank_imports_household_id_fkey',
  })
  household!: Rel<Household>;

  /** Null until the file is read, and when no bank was recognized (HAN-78). */
  @Enum({
    items: () => BankCode,
    type: 'enum',
    nativeEnumName: 'bank_code',
    nullable: true,
  })
  bank?: BankCode | null;

  @Enum({
    items: () => BankStatementFormat,
    type: 'enum',
    nativeEnumName: 'bank_statement_format',
    nullable: false,
  })
  format!: BankStatementFormat;

  /** sha256 (hex) of the uploaded file. */
  @Property({ type: 'text', nullable: false })
  file_sha256!: string;

  @Enum({
    items: () => BankImportStatus,
    type: 'enum',
    nativeEnumName: 'bank_import_status',
    nullable: false,
    default: BankImportStatus.PROCESSING,
  })
  status: BankImportStatus = BankImportStatus.PROCESSING;

  /** Set exactly when status is failed. */
  @Enum({
    items: () => BankImportErrorCode,
    type: 'enum',
    nativeEnumName: 'bank_import_error',
    nullable: true,
  })
  error_code?: BankImportErrorCode | null;

  /** Set with the rows. `clearedWarnings` erases what may name a person. */
  @Property({ type: 'jsonb', nullable: false, defaultRaw: `'[]'` })
  warnings: StatementWarning[] = [];

  @ManyToOne(() => User, {
    nullable: true,
    deleteRule: 'set null',
    updateRule: 'no action',
    fieldName: 'created_by_user_id',
    foreignKeyName: 'bank_imports_created_by_user_id_fkey',
  })
  created_by?: Rel<User> | null;

  @Property({ type: 'timestamptz', nullable: false, defaultRaw: 'NOW()' })
  created_at!: Date;

  /** Set exactly when status is confirmed. */
  @Property({ type: 'timestamptz', nullable: true })
  confirmed_at?: Date | null;

  /** In the order of the statement. */
  @OneToMany(() => BankTransaction, (transaction) => transaction.import, {
    orderBy: { row_index: 'asc' },
  })
  transactions = new Collection<BankTransaction>(this);
}
