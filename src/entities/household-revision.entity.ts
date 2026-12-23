import type { Rel } from '@mikro-orm/core';
import { Entity, ManyToOne, Property } from '@mikro-orm/decorators/legacy';
import { Household } from './household.entity';

/**
 * The budget revision of a household (HAN-269): grows on every write to its
 * budget data, once per transaction. Postgres triggers keep it at commit; the
 * application only reads it. A household with no row yet is at revision 0.
 *
 * Its own table, not a column of households: the households row is the lock
 * that joins (FOR SHARE) and deletes (FOR NO KEY UPDATE) take, and bumping it
 * at commit would deadlock with them.
 */
@Entity({ tableName: 'household_revisions' })
export class HouseholdRevision {
  @ManyToOne(() => Household, {
    primary: true,
    nullable: false,
    deleteRule: 'cascade',
    updateRule: 'no action',
    foreignKeyName: 'household_revisions_household_id_fkey',
  })
  household!: Rel<Household>;

  @Property({
    type: 'bigint',
    runtimeType: 'number',
    nullable: false,
    defaultRaw: '0',
  })
  revision!: number;
}
