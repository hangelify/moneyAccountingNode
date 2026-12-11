# HAN-199 Manual group of a bill line — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A bill line can hold a manually chosen category group that survives budget copies and bill moves, and never points at another budget's or a deleted group.

**Architecture:** A nullable `bill_sub_categories.group_id` holds only the manual group; `null` means "the category's group", resolved by readers. Nothing writes it yet (HAN-201), so the budget copy, the bill move and the group delete are taught to handle it first.

**Tech Stack:** NestJS, MikroORM 7 (legacy decorators, raw SQL), PostgreSQL 16, Jest int-specs (`test/jest-e2e.json`), Squawk.

**Spec:** `docs/superpowers/specs/2026-12-11-han-199-line-manual-group-design.md`

## Global Constraints

- No backfill, no `group_manual`, no API change.
- Names exactly: `bill_sub_categories_group_id_fkey` (`on update no action on delete set null`), `bill_sub_categories_group_id_partial_index` (`where "group_id" is not null`).
- Transactional migrations start with `set local lock_timeout = '5s'` and `set local statement_timeout = '60s'`; the concurrent index one uses `set` without `local`. Each file opens with a comment: what and why.
- Lock order stays bills → groups → categories.
- No new `eslint-disable`.
- Never run `migration:fresh` or `migration:down` on the dev database `accounting`. Use a throwaway one: create `accounting_han199`, prefix commands with `DB_NAME=accounting_han199`, drop it at the end.
- Run one int-spec: `npm run test:e2e -- <path>` (it builds its own database from the migrations).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. The target's group is deleted while a bill is moving into it: the line must not end up in a deleted group. Task 2, `a group deleted during the move…`.
2. A "group only" line (no category) keeps its group in a copy and in a move. Tasks 1 and 2.
3. A move loses the line's category but the target has the group: the group stays, the loss counters count only the category. Task 2, `remaps the manual group by name`.
4. The target has a deleted and a live group of the same name: the live one is taken. Task 2, same test.
5. A deleted group had lines in drafts and deleted bills: they are cleared too. Task 3.

---

### Task 1: Schema, and budget copies that keep the manual group

The copy belongs here: `COPIED_COLUMNS matches the schema` fails as soon as the column exists.

**Files:**

- Modify: `src/entities/bill-sub-category.entity.ts`
- Create: `src/migrations/Migration20261211140000_AddBillLineGroup.ts`
- Create: `src/migrations/Migration20261211140001_ValidateBillLineGroupFk.ts`
- Create: `src/migrations/Migration20261211140002_AddBillLineGroupIdIndex.ts`
- Modify: `src/migrations/.snapshot-accounting.json`
- Modify: `src/modules/household/household-copy-columns.ts`, `src/modules/household/household-copy.ts`
- Test: `test/category-groups-schema.int-spec.ts`, `test/db-indexes.int-spec.ts`, `src/modules/household/household-copy.int-spec.ts`

**Interfaces — Produces:** column `bill_sub_categories.group_id uuid null`; `BillSubCategory.group?: Rel<CategoryGroup> | null`.

- [ ] **Step 1: Write the failing tests.**

| File                     | Test                                                      | Assertion                                                                                                                          |
| ------------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `db-indexes`             | new `it.each` row                                         | `bill_sub_categories_group_id_partial_index` → `ON public.bill_sub_categories USING btree (group_id) WHERE (group_id IS NOT NULL)` |
| `category-groups-schema` | `clears a bill line's group_id when the group is deleted` | a line with `group_id` and no category; `delete from category_groups` → the line remains, `group_id` null                          |
| `category-groups-schema` | `rejects a bill line's group that does not exist`         | code `23503`, message has `bill_sub_categories_group_id_fkey`                                                                      |
| `category-groups-schema` | `has a validated %s`                                      | the existing FK test as `it.each` over both FKs                                                                                    |
| `category-groups-schema` | `replaces an INVALID index left by a failed run`          | the existing test as `it.each` over both index migrations and index names                                                          |
| `household-copy`         | `copies manual groups of lines`                           | see below                                                                                                                          |

In `household-copy`, give `line()` an optional last argument `groupId: string | null = null`. In the new test seed the rich household, then add to bill `c2` a line of amount 4 without category in the live group and a line of amount 3 of category `food` in the deleted group. On the copy, the lines of the bill in market `Closed`, by amount: `[3, <copy's Food>, <copy's deleted group>]`, `[4, null, <copy's live group>]`, `[17, <copy's Old>, null]`.

- [ ] **Step 2: Run** the three specs — Expected: FAIL, `column "group_id" of relation "bill_sub_categories" does not exist`.

- [ ] **Step 3: Entity.** `group` ManyToOne to `CategoryGroup`: `nullable`, `fieldName: 'group_id'`, `deleteRule: 'set null'`, `updateRule: 'no action'`, `foreignKeyName` as above. Doc comment: only a group the user chose; null means the category's group. Partial index through `@Index({ name, expression })`, like the category one.

- [ ] **Step 4: Migrations**, modelled on `Migration20261210120000`–`120002`: (1) add the column and the FK `not valid`; `down` drops the FK and the column; (2) `validate constraint`, empty `down` with the same comment; (3) `isTransactional()` false, `drop index concurrently if exists`, then `create index concurrently if not exists … where "group_id" is not null`; `down` drops it.

- [ ] **Step 5: Snapshot.** On the throwaway database: `migration:up`, then `npm run migration:create`; keep the changed snapshot, delete any generated migration. The snapshot diff must contain only the column, its FK and its index.

- [ ] **Step 6: Copy.** Add `'group_id'` to `COPIED_COLUMNS.bill_sub_categories`; in `TABLE_COPIES.bill_sub_categories` left join `map_category_groups g on g.old_id = s.group_id` and remap `group_id: 'g.new_id'`.

- [ ] **Step 7: Run** the three specs — Expected: PASS. Then on the throwaway database: `migration:fresh`, `migration:check`, `migration:drift` clean; `npx mikro-orm migration:down --to Migration20261211130000_SeedDefaultCategoryGroups`, then `migration:up`, without errors. `MIGRATIONS_BASE=origin/dev npm run migrations:lint` — 0 issues.

- [ ] **Step 8: Commit** `feat(bill): a bill line can hold a manual category group (HAN-199)`

---

### Task 2: Moving a bill remaps the manual group

**Files:**

- Modify: `src/modules/bill/bill-move.service.ts` (`moveBills`, `remapLines`)
- Test: `src/modules/bill/bill-move.int-spec.ts`

**Interfaces — Consumes:** Task 1's column. `MoveBillsResponseDto` does not change.

- [ ] **Step 1: Write the failing tests.** Add `group?: string | null` to `LineSpec`, `group_id` to `LineRow`, and both to `makeBill` and `linesOf`. Groups: A has `Pets`, `Gifts` and `Trips`; B has live `pets`, a deleted `PETS` and a deleted `Gifts`, no `Trips`.

| Test                                           | Lines before → `[category_id, group_id]` after                                                                                                                                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remaps the manual group by name`              | Food in Pets → `[bFood, live pets]`; no category in Pets → `[null, live pets]`; Misc in Pets → `[null, live pets]`; Food in Gifts → `[bFood, null]`; Food in Trips → `[bFood, null]`; Food, no group → `[bFood, null]`                                        |
| `a group deleted during the move is not taken` | one transaction locks B's `pets` `for update`; start the move of a line in Pets; wait until a backend waits on a lock; in that transaction set `deleted_at` and commit; the move fulfils and the line's `group_id` is null. Restore `deleted_at` in `finally` |

In the first test also assert the response: `lines_lost_category: 1`, `lines_lost_sub_category: 0`; and that the `Food in Trips` line keeps confidence 0.9: losing a group says nothing about the category.

- [ ] **Step 2: Run** `npm run test:e2e -- src/modules/bill/bill-move.int-spec.ts` — Expected: both new tests FAIL (the line still has A's group); the others PASS.

- [ ] **Step 3: Implement.**
  - `moveBills`, before `remapLines`: lock the target's live groups by id, `SELECT id FROM category_groups WHERE household_id = ? AND deleted_at IS NULL ORDER BY id FOR KEY SHARE`. Comment: deleting a group takes the row `FOR UPDATE`, so it either finished (the group is no longer live) or waits and then clears the moved lines.
  - `remapLines`: left join the source group by `prev.group_id` and the target's live group by `lower(name)`; set `group_id` to the latter's id. Extend its doc comment with the group rule.

- [ ] **Step 4: Run** the same command — Expected: PASS.

- [ ] **Step 5: Commit** `feat(bill-move): the manual group of a line follows by name (HAN-199)`

---

### Task 3: Deleting a group returns its lines to the category's group

**Files:**

- Modify: `src/modules/category-group/category-group.service.ts` (`remove`)
- Create: `src/modules/category-group/category-group-delete-lines.int-spec.ts`

**Interfaces — Consumes:** `BillSubCategory.group` (Task 1).

- [ ] **Step 1: Write the failing test** `clears the group of its lines only`, with setup and cleanup like `category-group-delete-limit.int-spec.ts`. Groups `Pets` and `Home`; category `Bread` in `Home`. Lines in `Pets`: `Bread` in a confirmed bill, no category in a draft, `Bread` in a deleted bill. One more line of `Bread` in `Home` by hand. After `remove(Pets)`: the first three have `group_id` null and their `category_id` unchanged; the fourth still has `Home`; `Bread` is still in `Home`.

- [ ] **Step 2: Run** `npm run test:e2e -- src/modules/category-group/category-group-delete-lines.int-spec.ts` — Expected: FAIL, the lines still have `Pets`.

- [ ] **Step 3: Implement.** In `remove`, after `changeCategoriesGroup`: `tx.nativeUpdate(BillSubCategory, { group: id }, { group: null })`. Extend the doc comment: lines put in the group by hand go back to their category's group.

- [ ] **Step 4: Run** the same command — Expected: PASS.

- [ ] **Step 5: Run everything:** `npm run verify`, then `npm run test:e2e` — Expected: both green. `git status` shows no stray snapshot change; drop the throwaway database.

- [ ] **Step 6: Commit** `feat(category-group): deleting a group releases its bill lines (HAN-199)`
