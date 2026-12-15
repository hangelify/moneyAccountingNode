import { Migration } from '@mikro-orm/migrations';

// The place of a line in its bill (HAN-245): lines had no order of their own,
// so every read could answer them differently. The default 0 is for the
// version still running during the deploy, which writes no position.
// Existing lines are numbered in their physical order, which is close to the
// order they were saved in. This can run only here: the update itself, like
// any later edit of a line, moves the row and changes its ctid.
export class Migration20261215120000_AddBillLinePosition extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    // A bill never has 2^31 lines.
    this.addSql(`
      -- squawk-ignore prefer-bigint-over-int
      alter table "bill_sub_categories" add column "position" int not null default 0;
    `);
    this.addSql(`
      update "bill_sub_categories" l
      set    "position" = n.position
      from   (select id,
                     row_number() over (partition by bill_id order by ctid) - 1 as position
              from   "bill_sub_categories") n
      where  n.id = l.id and n.position <> 0;
    `);
  }

  override down(): void {
    // The order of the lines is lost with the column.
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bill_sub_categories" drop column if exists "position";`,
    );
  }
}
