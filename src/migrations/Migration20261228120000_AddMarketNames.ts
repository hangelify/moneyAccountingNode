import { Migration } from '@mikro-orm/migrations';

const MARKET_NAMES = `
  create table "market_names" (
    "id" uuid not null default gen_random_uuid(),
    "household_id" uuid not null,
    "market_id" uuid not null,
    "name" text not null,
    "key" text null,
    "source" "market_name_source" not null,
    "created_at" timestamptz not null default now(),
    primary key ("id"),
    constraint "market_names_household_id_fkey"
      foreign key ("household_id") references "households" ("id")
      on update no action on delete cascade,
    constraint "market_names_market_id_fkey"
      foreign key ("market_id") references "markets" ("id")
      on update no action on delete cascade,
    constraint "market_names_name_check" check (char_length(name) <= 255)
  );
`;

// The names of markets (HAN-74). The table is new, so its indexes and
// constraints lock nothing in use. Existing markets get their names from
// `npm run markets:names`, which also shows the duplicates it would merge.
export class Migration20261228120000_AddMarketNames extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `create type "market_name_source" as enum ('receipt', 'manual', 'bank', 'backfill');`,
    );
    this.addSql(MARKET_NAMES);
    this.addSql(
      `create unique index "market_names_household_id_lower_name_unique" on "market_names" ("household_id", lower("name"));`,
    );
    this.addSql(
      `create index "market_names_household_id_key_index" on "market_names" ("household_id", "key") where "key" is not null;`,
    );
    this.addSql(
      `create index "market_names_market_id_index" on "market_names" ("market_id");`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(`drop table if exists "market_names";`);
    this.addSql(`drop type if exists "market_name_source";`);
  }
}
