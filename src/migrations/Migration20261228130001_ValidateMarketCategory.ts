import { Migration } from '@mikro-orm/migrations';

// Validates the constraints added NOT VALID by AddMarketCategory (HAN-73) in
// a transaction of its own, so rows can be written while it scans.
export class Migration20261228130001_ValidateMarketCategory extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    for (const name of [
      'markets_category_id_fkey',
      'markets_sub_category_id_fkey',
      'markets_category_check',
    ]) {
      this.addSql(`alter table "markets" validate constraint "${name}";`);
    }
  }

  override down(): void {
    // A validated constraint cannot be made NOT VALID again; the previous
    // migration's down drops them.
  }
}
