# HAN-193 Group limits schema — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a row of `category_limits` and `category_limit_carry_stops` target either a category or a group, while existing code keeps seeing category limits only.

**Architecture:** Three migrations (columns + `NOT VALID` constraints; validate; concurrent indexes), a nullable `category` and a new `group` on both entities, and an explicit `category_id is not null` condition in the three reads that would otherwise meet a group row.

**Tech Stack:** NestJS 12, MikroORM 7 (legacy decorators), PostgreSQL 16, Jest int-specs (`test/jest-e2e.json`), Squawk.

**Spec:** `docs/superpowers/specs/2026-12-11-han-193-group-limits-schema-design.md`

> **Changed after the final review (2026-12-11, owner's decision).** The first migration is split per table, so it cannot deadlock with a limit being saved: `…120000_AddGroupLimitTarget`, `…120001_AddGroupCarryStopTarget`, `…120002_ValidateGroupLimitTarget`, `…120003_AddGroupLimitIndexes`. Each has its own rollback check and nothing is exported; the tests run the whole `down()` instead of comparing the check's position.

## Global Constraints

- Names exactly: `category_limits_group_id_fkey`, `category_limits_one_target`, `category_limits_group_open_unique`, `category_limits_household_group_from_index`, `category_limit_carry_stops_group_id_fkey`, `category_limit_carry_stops_one_target`, `category_limit_carry_stops_group_unique`.
- Both new FKs: `on update no action on delete cascade` in SQL; `deleteRule: 'cascade', updateRule: 'no action'` in the entity (the config default is `cascade`, the drift check compares them).
- Existing indexes and constraints of categories do not change; no API response changes.
- Transactional migrations start with `set local lock_timeout = '5s';` and `set local statement_timeout = '60s';`; the non-transactional one uses `set` without `local`. Each file opens with a comment saying what and why.
- No Squawk setting changes. The only ignores: `-- squawk-ignore ban-drop-not-null` on the two `drop not null` statements, with the reason (no row without a category exists until HAN-195).
- Never run `migration:down` or `migration:fresh` on the dev database `accounting`; use a scratch one (Task 4).
- Run one int-spec: `npm run test:e2e -- <path>`. It recreates `accounting_e2e` from the migrations.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Rollback while group rows exist: refused before any index or constraint is dropped. Tests in Tasks 1 and 2.
2. Migrating a database that already holds category limits and marks: rows unchanged, constraints validate. Task 1 test `down and up again keep category rows`.
3. Index migration rerun after a failed concurrent build (INVALID index). Task 2 test.
4. A group limit in the period empties "bills outside limits" (`NOT IN` with `NULL`). Task 3 test.
5. Copying a budget that has group limits: succeeds, copies category limits only. Task 1 test.

---

### Task 1: A limit and a mark can target a group

**Files:**
- Create: `src/migrations/Migration20261211120000_AddGroupLimitTarget.ts`
- Create: `src/migrations/Migration20261211120001_ValidateGroupLimitTarget.ts`
- Modify: `src/entities/category-limit.entity.ts`, `src/entities/category-limit-carry-stop.entity.ts`, `src/migrations/.snapshot-accounting.json`
- Modify: `src/modules/category-limit/category-limit.service.ts` (`toDto`)
- Modify: `src/modules/household/household-copy-columns.ts`, `src/modules/household/household-copy.ts`
- Test: create `test/group-limits-schema.int-spec.ts`; modify `test/category-limits-migration.int-spec.ts`, `src/modules/household/household-copy.int-spec.ts`

**Interfaces:**
- Produces: on both entities `category?: Rel<Category> | null` and `group?: Rel<CategoryGroup> | null` (column `group_id`).
- Produces: `export const GROUP_LIMIT_ROWS_GUARD_SQL: string` in `Migration20261211120000_AddGroupLimitTarget.ts`, a `do $$` block (pattern: `LEGACY_ROWS_GUARD_SQL`). It counts rows with `group_id is not null` in both tables and, if any, raises `category_limits/category_limit_carry_stops: % group rows found, export and delete them before rolling back HAN-193`.

- [ ] **Step 1: Write the failing schema spec** `test/group-limits-schema.int-spec.ts`. Copy the harness of `test/category-groups-schema.int-spec.ts` (a transaction rolled back per test, `sql`, `failure`). Helpers: `setup(): Promise<{ householdId, categoryId, groupId }>`, `limit(target, from, to)` and `mark(target, periodType, periodStart)`, where `target = { categoryId?: string; groupId?: string }`. Tests:

| Test | Assertion |
|---|---|
| `rejects a limit without a target or with two` | `23514`, message contains `category_limits_one_target`, both cases |
| `rejects a mark without a target or with two` | `23514`, message contains `category_limit_carry_stops_one_target`, both cases |
| `accepts a limit and a mark of a group` | both inserts resolve |
| `deleting a group row deletes its limits and marks` | after `delete from category_groups`, 0 rows with that `group_id` in both tables; the category's limit stays |
| `has validated constraints` | the two FKs and two CHECKs above: four rows, all `convalidated = true` |
| `rollback refuses a group limit` / `… a group mark` | `failure(GROUP_LIMIT_ROWS_GUARD_SQL)` message contains `group rows found`, one test per table |
| `rollback of AddGroupLimitTarget checks group rows before dropping anything` | in `getQueries()` after `down()`, the guard's index is lower than that of the first query matching `/drop/i` |
| `down and up again keep category rows` | with one category limit and one category mark: run `down()` of `AddGroupLimitTarget`; `information_schema.columns` has no `group_id` and `category_id` has `is_nullable = 'NO'` in both tables; run `up()` of both migrations; the same two row ids remain with `group_id` null |

  Run migration queries inside the test's transaction: `new Migration…(orm.em.getDriver(), orm.config)`, call `up()` or `down()`, execute each of `getQueries()` through `sql`.

- [ ] **Step 2: Update the two existing specs.**
  - `category-limits-migration.int-spec.ts`: the expected CHECK list becomes `['category_limits_amount_positive', 'category_limits_effective_range', 'category_limits_one_target']`.
  - `household-copy.int-spec.ts`, new test `leaves out limits and marks of groups` after `leaves copied categories without a group`: `seedRichHousehold()`, insert a group, one open MONTHLY limit and one mark of that group in `s.h`; after `copy(s.h, s.b, 'Mine')`, `expect(await counts(copyId)).toEqual(richCounts)`.

- [ ] **Step 3: Run** `npm run test:e2e -- test/group-limits-schema.int-spec.ts test/category-limits-migration.int-spec.ts src/modules/household/household-copy.int-spec.ts` — Expected: FAIL (the migration module is missing; no `category_limits_one_target`; no column `group_id`).

- [ ] **Step 4: Write `AddGroupLimitTarget`.** `up()`, for each table: `alter column "category_id" drop not null` (its own `addSql` with the ignore comment); `add column "group_id" uuid null`; the FK `not valid`; the CHECK `num_nonnulls(category_id, group_id) = 1` `not valid`. `down()`: timeouts, the guard, then for each table drop the CHECK, the FK and the column, and `alter column "category_id" set not null`.

- [ ] **Step 5: Write `ValidateGroupLimitTarget`**: timeouts, then `validate constraint` for all four. Empty `down()` with the comment used in `ValidateCategoryGroupFk`.

- [ ] **Step 6: Change the entities.** `category` becomes `nullable: true`; add `group` (`nullable: true, fieldName: 'group_id'`, FK name and rules from Global Constraints) and the `@Check`. Update both class comments: a row targets a category or a group (HAN-164), exactly one. In `toDto`, throw `InternalServerErrorException('Limit <id> has no category')` when `row.category` is empty; it narrows the type, and Task 3 keeps group rows out of the list.

- [ ] **Step 7: Budget copy.** Add `'group_id'` to both tables in `COPIED_COLUMNS` with the comment `// limits of groups are not copied yet (HAN-237)`, and `group_id: 'null'` to both `remap`s. The existing inner join on `map_categories` already drops group rows.

- [ ] **Step 8: Regenerate the snapshot:** `npm run migration:create`, keep the updated `.snapshot-accounting.json`, compare the generated SQL with yours, delete the generated migration file.

- [ ] **Step 9: Run** the command of Step 3 — Expected: PASS. Then `npm run type-check`; `MIGRATIONS_BASE=origin/dev npm run migrations:lint` — 0 issues.

- [ ] **Step 10: Commit** `feat(category-limit): limits and carry stops can target a group (HAN-193)`.

---

### Task 2: Indexes for group limits

**Files:**
- Create: `src/migrations/Migration20261211120002_AddGroupLimitIndexes.ts`
- Modify: both entities, `src/migrations/.snapshot-accounting.json`
- Test: `test/db-indexes.int-spec.ts`, `test/group-limits-schema.int-spec.ts`

**Interfaces:**
- Consumes: `GROUP_LIMIT_ROWS_GUARD_SQL` and `group_id` from Task 1.
- Produces: unique index on `(group_id, period_type, period_start)`, not partial, so HAN-194 can write `on conflict (group_id, period_type, period_start)`.

- [ ] **Step 1: Write the failing tests.** Rows for the `it.each` in `db-indexes.int-spec.ts`:

```ts
[
  'category_limits_group_open_unique',
  'CREATE UNIQUE INDEX category_limits_group_open_unique ON public.category_limits USING btree (group_id) WHERE (effective_to IS NULL)',
],
[
  'category_limits_household_group_from_index',
  'ON public.category_limits USING btree (household_id, group_id, effective_from)',
],
[
  'category_limit_carry_stops_group_unique',
  'CREATE UNIQUE INDEX category_limit_carry_stops_group_unique ON public.category_limit_carry_stops USING btree (group_id, period_type, period_start)',
],
```

  In `group-limits-schema.int-spec.ts`:

| Test | Assertion |
|---|---|
| `allows one open version per group` | closed `2026-01-01 → 2026-02-01` plus open from `2026-02-01` resolve; a second open one fails with `23505` on `category_limits_group_open_unique` |
| `allows one mark per group and period` | the same group, type and start fails with `23505` on `category_limit_carry_stops_group_unique`; another start and another type resolve |
| `rollback of AddGroupLimitIndexes checks group rows before dropping anything` | guard before the first `/drop/i` query, as in Task 1 |
| `replaces INVALID indexes left by a failed run` | separate `describe` outside a transaction, as `replaces an INVALID index left by a failed run` in `category-groups-schema.int-spec.ts`, for all three indexes; each ends with `indisvalid = true` |

- [ ] **Step 2: Run** `npm run test:e2e -- test/db-indexes.int-spec.ts test/group-limits-schema.int-spec.ts` — Expected: FAIL (migration module and indexes missing).
- [ ] **Step 3: Write `AddGroupLimitIndexes`** on the pattern of `Migration20261210120002_AddCategoriesGroupIdIndex`: `isTransactional()` returns `false`; for each index, `drop index concurrently if exists`, then `create [unique] index concurrently if not exists`. `down()`: timeouts, the guard, three `drop index concurrently if exists`. The comment says why the guard is here too: this migration is rolled back first.
- [ ] **Step 4: Add the indexes to the entities**: both unique ones through `@Index({ name, expression })`, the lookup one through `@Index({ name, properties: ['household', 'group', 'effective_from'] })`. Regenerate the snapshot as in Task 1 Step 8.
- [ ] **Step 5: Run** the command of Step 2 — Expected: PASS. `MIGRATIONS_BASE=origin/dev npm run migrations:lint` — 0 issues.
- [ ] **Step 6: Commit** `feat(category-limit): indexes for limits of groups (HAN-193)`.

---

### Task 3: Existing reads skip group rows

**Files:**
- Modify: `src/modules/bill/limited-categories.ts`, `src/modules/category-limit/category-limit.service.ts` (`list`), `src/modules/category-limit/limit-report.queries.ts` (marks in `readLimits`)
- Test: `src/modules/bill/bill-outside-limits.int-spec.ts`, `src/modules/category-limit/category-limit.int-spec.ts`, `src/modules/category-limit/limit-report.int-spec.ts`

**Interfaces:**
- Consumes: `group_id` from Task 1. Function signatures do not change.

- [ ] **Step 1: Write the tests.** Each inserts a group and its rows with raw SQL. In the first two specs the household is shared, so delete the group in `finally` (its rows cascade).
  - `bill-outside-limits.int-spec.ts`, `a limit of a group does not hide outside lines`: a group MONTHLY limit from `2026-09-01`, open; then `ids(await list())` equals `[b.o5, b.o2, b.o1]` and `other_total` is `57.5`.
  - `category-limit.int-spec.ts`, `list leaves out limits of groups, with and without history`: in household `a`, results of `service.list(a, false, NOW)` and `service.list(a, true, NOW)` taken before adding a group limit from `2026-11-01` equal those taken after.
  - `limit-report.int-spec.ts`, `a limit and a mark of a group do not change the report`: a fresh household with a category limited MONTHLY 100 from September, bills in that category, in an unlimited one and without a category; `report(hid, MONTHLY, '2026-11-15')` before and after adding a group limit from `2026-09-01` and a group mark on `2026-10-01` are equal.
- [ ] **Step 2: Run** `npm run test:e2e -- src/modules/bill/bill-outside-limits.int-spec.ts src/modules/category-limit/category-limit.int-spec.ts src/modules/category-limit/limit-report.int-spec.ts` — Expected: the first two new tests FAIL (only `b.o2` listed; `has no category`). The report test already passes: it pins the behaviour, since a mark without a category matches no row today.
- [ ] **Step 3: Add the condition**: `AND category_id IS NOT NULL` in `limitedCategoryIdsSql` and in the marks query; `category: { $ne: null }` in both `where` branches of `list`. Replace the `is NOT NULL, so NOT IN is safe` comment in `limited-categories.ts`: limits of groups have no category and are left out, which also keeps `NOT IN` safe from `NULL`; HAN-196 counts them.
- [ ] **Step 4: Run** the command of Step 2 — Expected: PASS, with every existing test unchanged.
- [ ] **Step 5: Commit** `feat(category-limit): existing limit reads skip limits of groups (HAN-193)`.

---

### Task 4: Whole-branch verification

- [ ] **Step 1: Up, down and up on a scratch database.** Create `accounting_han193` on the local PostgreSQL server. With `DB_NAME=accounting_han193 MIKRO_ORM_MIGRATIONS_SNAPSHOT=false` set: `npm run migration:up`; `npm run migration:down` three times; `npm run migration:up`. Expected: no errors, and after the three downs `category_limits` has no `group_id`.
- [ ] **Step 2:** With `DB_NAME=accounting_han193`: `npm run migration:check && npm run migration:drift` — both clean; `git diff --exit-code -- src/migrations/.snapshot-accounting.json` — no change. Drop `accounting_han193`.
- [ ] **Step 3:** `npm run verify && npm run test:e2e` — all green.
- [ ] **Step 4:** Comment the result in HAN-193. Pushing and the PR to `dev` (`Fixes HAN-193`) wait for the owner's word.
