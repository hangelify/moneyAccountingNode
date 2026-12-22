import { Migration } from '@mikro-orm/migrations';

/** Tables whose rows carry household_id themselves. */
const DIRECT_TABLES = [
  'bills',
  'categories',
  'category_groups',
  'category_limits',
  'category_limit_carry_stops',
  'markets',
  'bill_duplicate_dismissals',
  'household_members',
] as const;

/** Tables that reach their household through a parent row. */
const VIA_PARENT: readonly (readonly [table: string, fn: string])[] = [
  ['bill_sub_categories', 'touch_household_revision_via_bill'],
  ['sub_categories', 'touch_household_revision_via_category'],
];

/** The bump, with its once-per-transaction flag, and the trigger functions. */
const FUNCTIONS: readonly string[] = [
  `
      create function bump_household_revision(hid uuid) returns void
      language plpgsql as $$
      declare
        flag text := 'budget_revision.h' || replace(hid::text, '-', '');
      begin
        if hid is null or current_setting(flag, true) = '1' then
          return;
        end if;
        perform set_config(flag, '1', true);
        update households set revision = revision + 1 where id = hid;
      end $$;
  `,
  `
      create function touch_household_revision() returns trigger
      language plpgsql as $$
      begin
        if tg_op in ('UPDATE', 'DELETE') then
          perform bump_household_revision(old.household_id);
        end if;
        if tg_op in ('INSERT', 'UPDATE') then
          perform bump_household_revision(new.household_id);
        end if;
        return null;
      end $$;
  `,
  // At commit the parent may be gone (a cascade delete); its own trigger
  // has counted the change then.
  `
      create function touch_household_revision_via_bill() returns trigger
      language plpgsql as $$
      begin
        if tg_op in ('UPDATE', 'DELETE') then
          perform bump_household_revision(
            (select household_id from bills where id = old.bill_id));
        end if;
        if tg_op in ('INSERT', 'UPDATE') then
          perform bump_household_revision(
            (select household_id from bills where id = new.bill_id));
        end if;
        return null;
      end $$;
  `,
  `
      create function touch_household_revision_via_category() returns trigger
      language plpgsql as $$
      begin
        if tg_op in ('UPDATE', 'DELETE') then
          perform bump_household_revision(
            (select household_id from categories where id = old.category_id));
        end if;
        if tg_op in ('INSERT', 'UPDATE') then
          perform bump_household_revision(
            (select household_id from categories where id = new.category_id));
        end if;
        return null;
      end $$;
  `,
  `
      create function touch_household_revision_self() returns trigger
      language plpgsql as $$
      begin
        perform bump_household_revision(new.id);
        return null;
      end $$;
  `,
];

const trigger = (table: string): string => `${table}_budget_revision`;

// The budget revision (HAN-269): a counter on the household that grows on
// every write to its budget data, so a client can ask cheaply whether
// anything changed. Triggers keep it, whatever wrote the row (ORM, native
// SQL, background jobs).
//
// The triggers are deferred to commit: the households row is then locked
// last, after every FOR UPDATE a write takes on child rows, so two writers in
// one household cannot deadlock on it. A transaction-local flag makes it one
// step per household per transaction, however many rows were written.
export class Migration20261222201829_AddHouseholdRevision extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "households" add column "revision" bigint not null default 0;`,
    );

    for (const fn of FUNCTIONS) this.addSql(fn);

    for (const table of DIRECT_TABLES) {
      this.addSql(
        `create constraint trigger "${trigger(table)}" after insert or update or delete on "${table}" deferrable initially deferred for each row execute function touch_household_revision();`,
      );
    }
    for (const [table, fn] of VIA_PARENT) {
      this.addSql(
        `create constraint trigger "${trigger(table)}" after insert or update or delete on "${table}" deferrable initially deferred for each row execute function ${fn}();`,
      );
    }
    // Not on the bump's own update, which only changes the revision.
    this.addSql(
      `create constraint trigger "${trigger('households')}" after update on "households" deferrable initially deferred for each row when (old.revision = new.revision) execute function touch_household_revision_self();`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    for (const table of [
      ...DIRECT_TABLES,
      ...VIA_PARENT.map(([t]) => t),
      'households',
    ]) {
      this.addSql(`drop trigger if exists "${trigger(table)}" on "${table}";`);
    }
    for (const fn of [
      'touch_household_revision_self()',
      'touch_household_revision_via_category()',
      'touch_household_revision_via_bill()',
      'touch_household_revision()',
      'bump_household_revision(uuid)',
    ]) {
      this.addSql(`drop function if exists ${fn};`);
    }
    this.addSql(`alter table "households" drop column if exists "revision";`);
  }
}
