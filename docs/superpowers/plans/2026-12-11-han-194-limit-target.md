# HAN-194 Limit target — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Write limits and "do not carry over" marks of a category or of a group with one code path, and close a group's limit when the group is deleted.

**Architecture:** A `LimitTarget` value (`{ type, id }`) replaces the category id in the marks' SQL and in the limit write. Everything that differs between the two targets lives in `limit-target.ts`. `writeCategoryLimit` stays as a wrapper, so category callers and tests do not change.

**Tech Stack:** NestJS, MikroORM 7, PostgreSQL 16, Jest int-specs (`test/jest-e2e.json`).

**Spec:** `docs/superpowers/specs/2026-12-11-han-194-limit-target-design.md`

## Global Constraints

- No migration, no API change. `CategoryLimitService`, `limit-versions.ts`, `limit-chain.ts`, `limit-report.ts`, `limit-report.queries.ts` are not touched.
- Existing specs pass without edits; the only existing spec file that changes is `category-group-membership.int-spec.ts`, which gains tests.
- Error texts for categories stay as they are; for groups `Category` becomes `Category group`.
- Column and table names reach SQL only from the constant table in `limit-target.ts`.
- At most four parameters per function. No new `eslint-disable`: the one above `writeCategoryLimit` stays with the wrapper.
- Other modules import only from `../category-limit` (the barrel). `category-group → category-limit` was checked: it adds no import cycle.
- Run one int-spec: `npm run test:e2e -- <path>`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A limit is created while its group is being deleted: a deleted group never keeps an open limit. Task 3, `a limit set during the delete…`.
2. The group delete fails after the limit was closed: limit, mark and group are as before. Task 3, `a failed delete…`.
3. A group and a category of that group both have a limit: changing or marking one leaves the other alone. Tasks 1 and 2, `… does not touch the category's`.
4. The group is deleted twice: the second answers 404 and changes neither the limit nor the mark. Task 3, `a second delete…`.
5. A group limit is replaced after the budget's currency changed: the new version has the new currency, the old one keeps its own. Task 2, `takes the household currency…`.

---

### Task 1: Marks of a limit target

**Files:**

- Create: `src/modules/category-limit/limit-target.ts`
- Modify: `src/modules/category-limit/carry-stops.ts`
- Modify: `src/modules/category-limit/category-limit-write.ts` (the three places that build a mark key)
- Modify: `src/modules/category-limit/limit-report.service.ts` (`setCarryOver`: the `CarryStopKey`)
- Test: create `src/modules/category-limit/group-limit.int-spec.ts`

**Interfaces — Produces** (`limit-target.ts`):

```ts
export interface LimitTarget {
  type: 'category' | 'group';
  id: string;
}
export interface LimitScope {
  householdId: string;
  target: LimitTarget;
}

/** What differs between the targets in SQL and messages. */
export const TARGETS: Record<
  LimitTarget['type'],
  {
    table: 'categories' | 'category_groups';
    column: 'category_id' | 'group_id';
    label: 'Category' | 'Category group';
    /** A deleted target still takes marks: the report lists archived categories, never deleted groups. */
    markedWhenDeleted: boolean; // category: true, group: false
  }
>;
```

`carry-stops.ts`: `CarryStopKey extends LimitScope { periodType; periodStart }`. The signatures of `insertCarryStop(tx, key, userId)`, `deleteCarryStop(tx, key)` and `assertLimitAt(tx, key)` stay.

- [ ] **Step 1: Write the failing spec** `group-limit.int-spec.ts`. Harness as in `category-limit.int-spec.ts` (`MikroORM.init(createMikroOrmConfig())`, one user, households A and B in EUR, cleanup in `afterAll`). Helpers: `category(groupId?)`, `group(household = a, deleted = false)`, both returning ids; `limitRow(target, type, from, to)` inserting by SQL; `marksOf(target)` returning `[period_type, period_start, created_by_id][]` by `period_start`; `inTx(run)` = `orm.em.fork().transactional(run)`. Tests in `describe('marks of a group')`, with a group limit MONTHLY from `2026-10-01`, open:

| Test                                                       | Assertion                                                                                                                                           |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `marks and unmarks a period, both idempotent`              | `insertCarryStop` twice for MONTHLY `2026-10-01` → `marksOf` is `[[MONTHLY, '2026-10-01', userId]]`; `deleteCarryStop` twice → `[]`                 |
| `a mark of the group does not touch the category's`        | a category in the group has the same mark; after inserting and deleting the group's, the category's is still there                                  |
| `accepts a period the limit covers`                        | `assertLimitAt` for MONTHLY `2026-10-01` resolves                                                                                                   |
| `404 without a limit of the type on the day`               | MONTHLY `2026-09-01` and QUARTERLY `2026-10-01` reject with `NotFoundException`, message `Category group with ID <id> has no <type> limit on <day>` |
| `404 for an unknown, another household's or deleted group` | `it.each`, the last two with a limit in force → `NotFoundException`, message `Category group with ID <id> not found`                                |

- [ ] **Step 2: Run** `npm run test:e2e -- src/modules/category-limit/group-limit.int-spec.ts` — Expected: FAIL, `CarryStopKey` has no `target`.

- [ ] **Step 3: Implement.** Write `limit-target.ts`. In `carry-stops.ts` take table, column and label from `TARGETS[key.target.type]`; the conflict target becomes `(${column}, period_type, period_start)`, which both unique indexes match; `assertLimitAt` adds `AND deleted_at IS NULL` when `markedWhenDeleted` is false. Update the file and function comments from "category" to "target". In `category-limit-write.ts` and `setCarryOver` pass `target: { type: 'category', id: categoryId }`.

- [ ] **Step 4: Run** `npm run test:e2e -- src/modules/category-limit` — Expected: PASS, the two existing specs unedited.

- [ ] **Step 5: Commit** `feat(category-limit): marks of a limit can target a group (HAN-194)`

---

### Task 2: Write a limit of a target

**Files:**

- Modify: `src/modules/category-limit/limit-target.ts`, `src/modules/category-limit/category-limit-write.ts`, `src/modules/category-limit/index.ts`
- Test: `src/modules/category-limit/group-limit.int-spec.ts`

**Interfaces:**

- Consumes: `LimitScope`, `TARGETS` (Task 1).
- Produces, in `limit-target.ts`:

```ts
export type LockedTarget = { category: Category } | { group: CategoryGroup };
/** The live target of the household, locked FOR UPDATE; else 404. */
export function lockTarget(
  tx: EntityManager,
  scope: LimitScope,
): Promise<LockedTarget>;
```

- Produces, in `category-limit-write.ts` and exported from the barrel:

```ts
export function writeLimit(
  tx: EntityManager,
  scope: LimitScope,
  change: CategoryLimitChange,
  opts: WriteCategoryLimitOptions,
): Promise<CategoryLimit | null>;
```

- [ ] **Step 1: Write the failing tests** in `describe('limit of a group')`. Helpers: `set(type, amount)` → the change; `write(groupId, change, day, opts = {})` running `writeLimit` in its own transaction with `{ userId, today: day, ...opts }`; `intervals(target)` → `[period_type, amount, effective_from, effective_to][]` by start.

| Test                                                                     | Writes (day)                                                                                    | Assertion                                                                                                                                                               |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sets a limit from the start of the period`                              | MONTHLY 300 (2026-11-15)                                                                        | returned row and the only DB row: `[MONTHLY, 300, '2026-11-01', null]`, EUR, `created_by_id = userId`, `category_id` null                                               |
| `replaces it within the period`                                          | MONTHLY 300, then 400 (both 2026-11-15)                                                         | `[[MONTHLY, 400, '2026-11-01', null]]`                                                                                                                                  |
| `closes the old version in a later period`                               | MONTHLY 300 (2026-10-10), 400 (2026-11-15)                                                      | `[[MONTHLY, 300, '2026-10-01', '2026-11-01'], [MONTHLY, 400, '2026-11-01', null]]`                                                                                      |
| `month → quarter rewrites from the quarter start`                        | MONTHLY 300 (2026-09-10), MONTHLY 350 (2026-10-10), QUARTERLY 900 (2026-11-15)                  | `[[MONTHLY, 300, '2026-09-01', '2026-10-01'], [QUARTERLY, 900, '2026-10-01', null]]`                                                                                    |
| `takes the household currency of the write`                              | own household: 300 (2026-10-10), currency → MDL, 5000 (2026-11-15)                              | currencies `['EUR', 'MDL']`                                                                                                                                             |
| `removing closes the period and marks it; setting again clears the mark` | MONTHLY 300, remove (both 2026-11-15); then MONTHLY 500 (2026-11-20)                            | after remove: `effective_to` `'2026-12-01'`, marks `[[MONTHLY, '2026-11-01', userId]]`; after set: `[[MONTHLY, 500, '2026-11-01', null]]`, marks `[]`                   |
| `a limit set after the old one expired marks the seam`                   | MONTHLY 100 (2026-09-05), remove (2026-11-15), QUARTERLY 300 (2026-12-05)                       | `[[MONTHLY, 100, '2026-09-01', '2026-10-01'], [QUARTERLY, 300, '2026-10-01', null]]`; marks on MONTHLY `2026-09-01` and `2026-11-01`                                    |
| `409 when forbidOpen meets an open limit`                                | 300, then 400 with `forbidOpen`                                                                 | `ConflictException`, `Category group with ID <id> already has a limit`; one row of 300                                                                                  |
| `404 when requireOpen meets none`                                        | set and remove with `requireOpen`                                                               | `NotFoundException`, `Category group with ID <id> has no limit`; no rows                                                                                                |
| `404 for an unknown, another household's or deleted group`               | `it.each`, MONTHLY 300                                                                          | `NotFoundException`, `Category group with ID <id> not found`; no rows                                                                                                   |
| `two creates at once: one wins`                                          | `Promise.allSettled` of 300 and 400 with `forbidOpen`                                           | one fulfilled, one `ConflictException`, one row                                                                                                                         |
| `a limit of the group does not touch the category's, nor the other way`  | category in the group: 100 via `writeCategoryLimit`; group: 400, then remove; then category 150 | after the group's writes the category has `[[MONTHLY, 100, '2026-11-01', null]]` and no marks; after the category's write the group's intervals and marks are unchanged |

- [ ] **Step 2: Run** `npm run test:e2e -- src/modules/category-limit/group-limit.int-spec.ts` — Expected: FAIL, `writeLimit` is not exported.

- [ ] **Step 3: Implement.** Rename the body of `writeCategoryLimit` to `writeLimit`. `lockCategory` moves to `limit-target.ts` as `lockTarget`, the only place that branches on the type. Its result is spread into the filter of `loadVersions` and into the new `CategoryLimit`, so the other relation stays empty and the CHECK holds. Error texts use `TARGETS[type].label`. Keep the order: lock, clear the mark, load versions, plan, apply, marks. `writeCategoryLimit` keeps its signature and only calls `writeLimit` with a category scope. Move the doc comment to `writeLimit`, saying "target"; the wrapper gets one line. Export `writeLimit` from `index.ts`.

- [ ] **Step 4: Run** `npm run test:e2e -- src/modules/category-limit src/modules/category/category-delete-limit.int-spec.ts` — Expected: PASS, existing specs unedited.

- [ ] **Step 5: Commit** `feat(category-limit): one write path for limits of a category or a group (HAN-194)`

---

### Task 3: Deleting a group closes its limit

**Files:**

- Modify: `src/modules/category-group/category-group.service.ts` (`remove`)
- Test: create `src/modules/category-group/category-group-delete-limit.int-spec.ts`; modify `src/modules/category-group/category-group-membership.int-spec.ts`

**Interfaces:**

- Consumes: `writeLimit` from `../category-limit` (Task 2).
- Produces: `remove(id, householdId, now?)`, signature unchanged.

- [ ] **Step 1: Write the failing spec** `category-group-delete-limit.int-spec.ts`, harness as in `category/category-delete-limit.int-spec.ts`, `NOW = 2026-11-15T10:00:00Z`, limits inserted by SQL as MONTHLY 100 EUR:

| Test                                                               | Assertion after `remove(groupId, householdId, NOW)`                                                                                      |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `closes an open limit at the next month start and marks the month` | limit `2026-11-01 → 2026-12-01`; one mark MONTHLY `2026-11-01`, `created_by_id` null; `deleted_at` set; its category has `group_id` null |
| `leaves an already closing limit as it is`                         | limit `2026-11-01 → 2026-12-01` unchanged, no marks                                                                                      |
| `deletes a group without a limit`                                  | no limits, no marks, `deleted_at` set                                                                                                    |
| `leaves the limit of a category of the group open`                 | category limit `2026-11-01 → null`, no marks of the category                                                                             |
| `a second delete answers 404 and changes nothing`                  | second call with `now` in December → `NotFoundException`; limit and mark as after the first                                              |

- [ ] **Step 2: Add to `category-group-membership.int-spec.ts`** (it has `makeGroup`, `whileLocked`, `waitingOnLock`). Both call `remove` without `now`, so insert the open MONTHLY limit from `2026-01-01`:
  - `a failed delete leaves the limit and the group`: `makeGroup(true)`, the limit by SQL; inside `whileLocked(a, …)` start `remove`, `waitingOnLock()`, then cancel the waiting backend with `select pg_cancel_backend(pid) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`. Attach the rejection handler when starting `remove`. Expect: `remove` rejects; the limit is open, the group has no marks, `deleted_at` is null, category `a` is still in the group.
  - `a limit set during the delete never stays open on the deleted group`: `Promise.allSettled([service().remove(…), writeLimit(… set MONTHLY 100, userId null, today '2026-11-15')])` in separate transactions. Expect: `remove` fulfilled; `writeLimit` fulfilled or rejected with `NotFoundException`; no row of the group with `effective_to is null`.

- [ ] **Step 3: Run** `npm run test:e2e -- src/modules/category-group` — Expected: FAIL in `closes an open limit…`, `a second delete…` (limit still open). `a failed delete…` and the race may already pass: they guard the implementation.

- [ ] **Step 4: Implement.** In `remove`, between `lockGroup` and `changeCategoriesGroup`: `writeLimit(tx, { householdId, target: { type: 'group', id } }, { kind: 'remove' }, { userId: null, today: todayIsoDate(now) })`. Comment why here: the write only finds a live group, and limits are locked before categories. Extend the method's doc comment with the limit.

- [ ] **Step 5: Run** `npm run test:e2e -- src/modules/category-group test/category-groups.e2e-spec.ts` — Expected: PASS.

- [ ] **Step 6: Commit** `feat(category-group): deleting a group closes its limit (HAN-194)`

- [ ] **Step 7: Verify the whole change.** Expected: all green, no schema drift, and the diff of existing specs shows only the additions of Step 2.

```bash
npm run verify
npm run test:e2e
npm run migration:drift
git diff --stat origin/dev -- '*spec.ts'
```
