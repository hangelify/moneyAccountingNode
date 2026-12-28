import type { Rel } from '@mikro-orm/core';
import {
  Check,
  Entity,
  Enum,
  Index,
  ManyToOne,
  Property,
} from '@mikro-orm/decorators/legacy';
import { BaseEntity } from './base.entity';
import { Household } from './household.entity';
import { Market } from './market.entity';
import { MarketNameSource } from '../types/market-name-source.enum';

/**
 * One name of a market, as a receipt, a terminal or the user spelled it
 * (HAN-74): "Linella 222" and "Linella 35" are names of the market "Linella".
 *
 * A key leads to one live market, but a market has many names with one key,
 * so no unique index can say that. market-names.ts keeps the rule: names are
 * written under a lock of the household.
 */
@Entity({ tableName: 'market_names' })
@Index({
  name: 'market_names_household_id_lower_name_unique',
  expression:
    'create unique index "market_names_household_id_lower_name_unique" on "market_names" ("household_id", lower("name"))',
})
@Index({
  name: 'market_names_household_id_key_index',
  expression:
    'create index "market_names_household_id_key_index" on "market_names" ("household_id", "key") where "key" is not null',
})
@Index({ name: 'market_names_market_id_index', properties: ['market'] })
@Check({
  name: 'market_names_name_check',
  expression: 'char_length(name) <= 255',
})
export class MarketName extends BaseEntity {
  /** Always the household of its market. */
  @ManyToOne(() => Household, {
    nullable: false,
    deleteRule: 'cascade',
    updateRule: 'no action',
    foreignKeyName: 'market_names_household_id_fkey',
  })
  household!: Rel<Household>;

  @ManyToOne(() => Market, {
    nullable: false,
    deleteRule: 'cascade',
    updateRule: 'no action',
    foreignKeyName: 'market_names_market_id_fkey',
  })
  market!: Rel<Market>;

  /** The first spelling seen; may name a person (a sole trader). */
  @Property({ type: 'text', nullable: false })
  name!: string;

  /**
   * `normalizeMerchant(name).key`; null when another live market has the key,
   * so the name is found only as spelled.
   */
  @Property({ type: 'text', nullable: true })
  key?: string | null;

  @Enum({
    items: () => MarketNameSource,
    type: 'enum',
    nativeEnumName: 'market_name_source',
    nullable: false,
  })
  source!: MarketNameSource;

  @Property({ type: 'timestamptz', nullable: false, defaultRaw: 'NOW()' })
  created_at!: Date;
}
