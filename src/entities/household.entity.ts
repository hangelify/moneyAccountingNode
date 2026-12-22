import { Collection, type Opt, type Rel } from '@mikro-orm/core';
import {
  Entity,
  Property,
  BeforeCreate,
  ManyToOne,
  OneToMany,
  Index,
  Enum,
} from '@mikro-orm/decorators/legacy';
import { BaseEntity } from './base.entity';
import { User } from './user.entity';
import { HouseholdMember } from './household-member.entity';
import { HouseholdInvite } from './household-invite.entity';
import { Currency } from '../types/currency.enum';

@Entity({ tableName: 'households' })
@Index({ name: 'households_created_by_index', properties: ['created_by'] })
export class Household extends BaseEntity {
  @Property({ type: 'varchar', length: 255, nullable: false })
  name!: string;

  @Enum({
    items: () => Currency,
    type: 'enum',
    nativeEnumName: 'currency_enum',
    nullable: false,
  })
  currency!: Currency;

  @ManyToOne(() => User, {
    nullable: false,
    fieldName: 'created_by',
    foreignKeyName: 'households_created_by_fkey',
    updateRule: 'no action',
  })
  created_by!: Rel<User>;

  @Property({ type: 'timestamptz', nullable: false, defaultRaw: 'NOW()' })
  created_at!: Date;

  @Property({ type: 'timestamptz', nullable: true })
  deleted_at?: Date;

  /** The household this one was copied from on a shared delete (HAN-163). */
  @ManyToOne(() => Household, {
    nullable: true,
    fieldName: 'copied_from_id',
    foreignKeyName: 'households_copied_from_id_fkey',
    updateRule: 'no action',
    deleteRule: 'set null',
  })
  copied_from?: Rel<Household> | null;

  /**
   * Grows on every write to the budget data (HAN-269). Postgres triggers keep
   * it, once per transaction; the application only reads it.
   */
  @Property({
    type: 'bigint',
    runtimeType: 'number',
    nullable: false,
    defaultRaw: '0',
  })
  revision: Opt<number> = 0;

  @OneToMany(() => HouseholdMember, (m) => m.household)
  members = new Collection<HouseholdMember>(this);

  @OneToMany(() => HouseholdInvite, (i) => i.household)
  invites = new Collection<HouseholdInvite>(this);

  @BeforeCreate()
  beforeCreate() {
    this.created_at = new Date();
  }
}
