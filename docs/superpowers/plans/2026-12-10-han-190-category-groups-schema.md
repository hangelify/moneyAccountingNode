# HAN-190 Category groups schema — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the `category_groups` table and nullable `categories.group_id` (schema only, no API change).

**Architecture:** One new MikroORM entity `CategoryGroup`, a `group` ManyToOne on `Category`, three migrations (table + column + FK `NOT VALID`; FK validate; non-transactional `create index concurrently`), and `migrations.allOrNothing: false` so each migration runs in its own transaction.

**Tech Stack:** NestJS, MikroORM 7 (legacy decorators), PostgreSQL 16, Jest int-specs (`test/jest-e2e.json`), Squawk.

**Spec:** `docs/superpowers/specs/2026-12-10-han-190-category-groups-schema-design.md`

## Global Constraints

- Every FK on these tables: `updateRule: 'no action'` in the entity and `on update no action` in SQL (config default is `cascade`; drift check compares them).
- Constraint/index names exactly: `category_groups_household_id_fkey`, `category_groups_name_length_check`, `category_groups_household_id_index`, `category_groups_household_id_name_lower_unique`, `category_groups_household_id_template_key_unique`, `categories_group_id_fkey`, `categories_group_id_index`.
- `name text not null` + `check (char_length(name) between 1 and 40)`; `sort_order bigint not null default 0`; `template_key text null`; timestamps `timestamptz not null default now()`; `deleted_at timestamptz null`.
- Name unique: `(household_id, lower(name)) where deleted_at is null`. Template key unique: `(household_id, template_key) where template_key is not null` (deleted rows count).
- Transactional migrations start with `set local lock_timeout = '5s'; set local statement_timeout = '60s';`. Non-transactional: `set lock_timeout` / `set statement_timeout` (no `local`).
- Migrations are immutable once on dev; `npm run migrations:lint` (Squawk, all rules) must report 0 issues for the new files.
- Each migration file opens with a comment saying what and why (house style, see `Migration20261203100000_AddHouseholdCopiedFrom.ts`).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; messages `feat(category-group): … (HAN-190)`.

## Review Focus

1. Fresh database, all migrations pending in one `migration:up` (CI, `test/setup/global-setup.ts`) — must not hang on the concurrent index. Covered by Task 3 Step 5 (`migration:fresh`) and by the int-test suite booting at all.
2. Re-running the index migration after it failed midway (INVALID index left behind) — `drop index concurrently if exists` first. Covered by Task 3 test `index migration is re-runnable`.
3. `migration:down` back past all three, then `up` again — no leftovers. Task 4 Step 2.
4. Same group name in another household / after soft delete — allowed. Task 2 tests.
5. A soft-deleted group's `template_key` still blocks a new row with the same key in that household. Task 2 test.

---

### Task 1: Run each migration in its own transaction

**Files:**
- Modify: `src/mikro-orm.config.ts` (the `migrations` block)
- Create: `src/mikro-orm.config.spec.ts`

**Interfaces:**
- Produces: `createMikroOrmConfig().migrations.allOrNothing === false` (Task 3 relies on it).

- [ ] **Step 1: Write the failing test** — `src/mikro-orm.config.spec.ts`:

```ts
it('runs each migration in its own transaction', () => {
  const migrations = createMikroOrmConfig().migrations;
  expect(migrations?.transactional).not.toBe(false);
  expect(migrations?.allOrNothing).toBe(false);
});
```

- [ ] **Step 2: Run** `npm test -- src/mikro-orm.config.spec.ts` — Expected: FAIL (`allOrNothing` is `undefined`).
- [ ] **Step 3: Add `allOrNothing: false`** to the `migrations` block with a comment: one shared transaction would make a non-transactional migration (concurrent index) wait on locks held by an earlier pending migration and hang; trade-off — a failed run leaves earlier migrations applied (HAN-190).
- [ ] **Step 4: Run** `npm test -- src/mikro-orm.config.spec.ts` — Expected: PASS. Then `npm run type-check && npm run knip` — clean.
- [ ] **Step 5: Commit** `chore(migrations): run each migration in its own transaction (HAN-190)`.

---

### Task 2: `category_groups` table, `categories.group_id`, FK validate

**Files:**
- Create: `src/entities/category-group.entity.ts`
- Modify: `src/entities/category.entity.ts` (add `group`)
- Create: `src/migrations/Migration20261210120000_AddCategoryGroups.ts`
- Create: `src/migrations/Migration20261210120001_ValidateCategoryGroupFk.ts`
- Modify: `src/migrations/.snapshot-accounting.json`
- Create: `test/category-groups-schema.int-spec.ts`

**Interfaces:**
- Produces: `class CategoryGroup extends BaseEntity { household: Rel<Household>; name: string; sort_order: number; template_key?: string | null; created_at: Date; updated_at: Date; deleted_at?: Date }` (table `category_groups`); `Category.group?: Rel<CategoryGroup> | null` (column `group_id`). No inverse collection (knip).

- [ ] **Step 1: Write the failing int-spec** `test/category-groups-schema.int-spec.ts`, raw SQL in a rolled-back transaction per test (pattern: `test/unique-market-names.int-spec.ts`; a `setup()` inserts a user and two households). Tests:
  - `rejects a live name differing only in case` — insert `Groceries`, then `groceries` in same household → rejects with code `23505`, constraint `category_groups_household_id_name_lower_unique`.
  - `allows the name again after soft delete and in another household` — set `deleted_at = now()` on first, insert `GROCERIES` → ok; insert `Groceries` in household 2 → ok.
  - `template_key is unique per household, deleted rows included` — insert with `template_key 'groceries'`, soft-delete it, insert another `template_key 'groceries'` same household → `23505` on `category_groups_household_id_template_key_unique`; in household 2 → ok; two rows with `template_key null` → ok.
  - `rejects names outside 1–40 chars` — `''` and `'x'.repeat(41)` → `23514` on `category_groups_name_length_check`; `'x'.repeat(40)` → ok.
  - `defaults` — insert only `household_id, name` → `sort_order = '0'` (bigint as string), `template_key null`, `created_at/updated_at` set.
  - `deleting a group clears categories.group_id` — category with `group_id`, `delete from category_groups` → category's `group_id is null`.
  - `deleting a household deletes its groups` — `delete from households` → `count(*) = 0` for that household.
  - `categories_group_id_fkey is validated` — `select convalidated from pg_constraint where conname = 'categories_group_id_fkey'` → `true`.
- [ ] **Step 2: Run** `npm run test:e2e -- test/category-groups-schema.int-spec.ts` — Expected: FAIL (`relation "category_groups" does not exist`).
- [ ] **Step 3: Write `CategoryGroup` entity** mirroring `Category` (`@BeforeCreate/@BeforeUpdate` timestamps; `@Index` by name for `household`; `@Index({ expression })` for both unique indexes with the exact SQL from Global Constraints; `@Check({ name: 'category_groups_name_length_check', expression: 'char_length(name) between 1 and 40' })`; `@Property({ type: 'bigint', runtimeType: 'number' … default: 0 })` for `sort_order`). Add `Category.group` ManyToOne: `nullable: true, fieldName: 'group_id', foreignKeyName: 'categories_group_id_fkey', deleteRule: 'set null', updateRule: 'no action'`.
- [ ] **Step 4: Regenerate the snapshot** — on a dev DB at the latest migration run `npm run migration:create`; keep the updated `.snapshot-accounting.json`, use the generated SQL as reference, delete the generated migration file.
- [ ] **Step 5: Write `AddCategoryGroups`** (transactional): create table with PK, FK to `households` (`on update no action on delete cascade`), check, three indexes; `alter table "categories" add column "group_id" uuid null`; FK `categories_group_id_fkey … on update no action on delete set null not valid`. `down()`: drop the categories FK, drop column, drop table.
- [ ] **Step 6: Write `ValidateCategoryGroupFk`** — `alter table "categories" validate constraint "categories_group_id_fkey"`; empty `down()` with the same comment as `ValidateHouseholdCopiedFromFk`.
- [ ] **Step 7: Run** `npm run migration:up && npm run test:e2e -- test/category-groups-schema.int-spec.ts` — Expected: PASS. Then `MIGRATIONS_BASE=dev npm run migrations:lint` — 0 issues.
- [ ] **Step 8: Commit** `feat(category-group): category_groups table and categories.group_id (HAN-190)`.

---

### Task 3: Concurrent index on `categories.group_id`

**Files:**
- Create: `src/migrations/Migration20261210120002_AddCategoriesGroupIdIndex.ts`
- Modify: `src/entities/category.entity.ts` (`@Index({ name: 'categories_group_id_index', properties: ['group'] })`)
- Modify: `src/migrations/.snapshot-accounting.json`
- Modify: `test/db-indexes.int-spec.ts` (add row)
- Modify: `test/category-groups-schema.int-spec.ts`

**Interfaces:**
- Consumes: `allOrNothing: false` (Task 1); `categories.group_id` (Task 2).

- [ ] **Step 1: Write failing tests.**
  - `test/db-indexes.int-spec.ts` `it.each` row: `['categories_group_id_index', 'ON public.categories USING btree (group_id)']`.
  - `test/category-groups-schema.int-spec.ts` → `index migration is re-runnable`: outside a transaction, run the migration's `up()` queries twice via `conn.execute` (instantiate class as `runMigration` does in `unique-market-names.int-spec.ts`), then `select indisvalid from pg_index join pg_class on … where relname = 'categories_group_id_index'` → exactly one row, `true`.
- [ ] **Step 2: Run** both specs — Expected: FAIL (index missing / class not found).
- [ ] **Step 3: Write the migration** with `override isTransactional(): boolean { return false; }`. `up()`: `set lock_timeout = '5s'`, `set statement_timeout = '60s'`, `drop index concurrently if exists "categories_group_id_index"`, `create index concurrently "categories_group_id_index" on "categories" ("group_id")`. `down()`: the two `set`s + `drop index concurrently if exists`. Header comment: why concurrent, why drop-first (INVALID index after a failed run), timeouts are best-effort because MikroORM runs non-transactional queries through the pool without a pinned connection.
- [ ] **Step 4: Add the `@Index` on `Category`, regenerate the snapshot** as in Task 2 Step 4 (discard generated migration).
- [ ] **Step 5: Run** `npm run migration:fresh` on the dev DB — Expected: completes without hanging (all migrations pending in one run). Then both specs — PASS; `MIGRATIONS_BASE=dev npm run migrations:lint` — 0 issues.
- [ ] **Step 6: Commit** `feat(category-group): concurrent index on categories.group_id (HAN-190)`.

---

### Task 4: Whole-branch verification

- [ ] **Step 1:** `npm run migration:check && npm run migration:drift` — both clean.
- [ ] **Step 2:** `npx mikro-orm migration:down --to Migration20261203100001_ValidateHouseholdCopiedFromFk` then `npm run migration:up` — no errors; `\d categories` has no `group_id` between the two.
- [ ] **Step 3:** `npm run verify && npm run test:e2e` — all green.
- [ ] **Step 4:** Commit any snapshot/format fix-ups; open PR `feat/han-190-category-groups-schema → dev` with `Fixes HAN-190`.
