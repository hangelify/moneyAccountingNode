import { Migration } from '@mikro-orm/migrations';

// The category a market remembers for its bank expenses (HAN-73). The
// constraints are added NOT VALID and validated in the next migration
// (Squawk). No market has a category yet, so nothing is filled in.
export class Migration20261228130000_AddMarketCategory extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(`create type "market_category_source" as enum ('user', 'ai');`);
    this.addSql(
      `alter table "markets" add column "category_id" uuid null, add column "sub_category_id" uuid null, add column "category_source" "market_category_source" null, add column "category_set_at" timestamptz null;`,
    );
    this.addSql(
      `alter table "markets" add constraint "markets_category_id_fkey" foreign key ("category_id") references "categories" ("id") on update no action on delete no action not valid;`,
    );
    this.addSql(
      `alter table "markets" add constraint "markets_sub_category_id_fkey" foreign key ("sub_category_id") references "sub_categories" ("id") on update no action on delete no action not valid;`,
    );
    this.addSql(
      `alter table "markets" add constraint "markets_category_check" check ((category_id is null) = (category_source is null) and (category_id is null) = (category_set_at is null) and (sub_category_id is null or category_id is not null)) not valid;`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "markets" drop constraint if exists "markets_category_check", drop constraint if exists "markets_sub_category_id_fkey", drop constraint if exists "markets_category_id_fkey";`,
    );
    this.addSql(
      `alter table "markets" drop column if exists "category_set_at", drop column if exists "category_source", drop column if exists "sub_category_id", drop column if exists "category_id";`,
    );
    this.addSql(`drop type if exists "market_category_source";`);
  }
}
