# HAN-169 Group or category limit — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A limit is set either on a group or on its categories: a conflicting write answers 409 with the limits in the way, and repeats with their ids to replace them at once.

**Architecture:** One file, `limit-rule.ts`, finds the limits in the way, compares them with the confirmed ids, and ends them or throws. `writeLimit` calls it for every `set`; assigning categories to a group calls it between locking the categories and moving them. An advisory lock per household makes these writes run one at a time.

**Tech Stack:** NestJS, MikroORM 7, PostgreSQL 16, class-validator, Jest unit and int/e2e specs (`test/jest-e2e.json`).

**Spec:** `docs/superpowers/specs/2026-12-11-han-169-group-or-category-limit-design.md`

## Global Constraints

- Node 24: `export PATH=~/.nvm/versions/node/v24.21.0/bin:$PATH`.
- No migration, no new `eslint-disable`, no edits to check settings or baselines. At most 4 parameters, 60 lines per function, 300 per file.
- `category-group` imports from `category-limit` through its `index.ts`; never the other way.
- One set of version rules: ending a limit and replacing it share `endVersionsAt`.
- `reason` values, exactly: `group_has_category_limits`, `category_in_limited_group`, `move_conflicts_with_group_limit`. Body field: `replace_limit_ids`, 0–1000 different uuids, optional.
- Lock order: household advisory lock → group row → category rows by id → limits. `DELETE` of a limit and deleting a category do not take the advisory lock.
- The present 404s and the 409 "already has a limit" are checked before the rule; that 409 keeps its body.
- Out of scope: the report, existing pairs, the front end.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Nothing is pushed.

## Review Focus

1. Another member changes the amount of a limit after it was shown as a conflict: the old confirmation must not remove the new version. Task 1, `an old confirmation does not cover a changed limit`.
2. A removed limit still running to the end of its period: it conflicts, and can be replaced like an open one. Task 1, `a removed limit still in force`.
3. Period types differ: a yearly category limit is replaced by a monthly group limit and ends in the middle of its year. Task 1, `ends a yearly limit at the start of the month`.
4. One category has several versions inside the new limit's year: all of them are listed and must all be confirmed. Task 1, `lists every version a yearly limit covers`.
5. A client repeats an id in upper case: it still counts as confirmed. Task 1 and Task 3, `accepts ids in upper case`.

## File Structure

| File (in `src/modules/category-limit/`) | Responsibility |
| --- | --- |
| `limit-rule.ts` (new) | advisory lock, conflicts of a set and of a move, confirmation, 409 and its reasons |
| `limit-rows.ts` (new) | `toVersion` and `applyPlan`, moved out of `category-limit-write.ts`, and `endRows` |
| `category-limit-mapper.ts` (new) | `toCategoryLimitDto`, moved out of `category-limit.service.ts` |
| `dto/replace-limit-ids.ts` (new) | the decorator of the `replace_limit_ids` field |
| `dto/limit-conflict.dto.ts` (new) | the 409 body for Swagger (Task 3) |
| `limit-versions.ts` | + `endVersionsAt` |
| `limit-target.ts` | + `lockCategories`, moved from `category-group-membership.ts` |

---

### Task 1: The rule for setting a limit

**Files:**

- Create: `limit-rule.ts`, `limit-rows.ts`, `category-limit-mapper.ts`, `dto/replace-limit-ids.ts`
- Modify: `limit-versions.ts`, `limit-target.ts`, `category-limit-write.ts`, `category-limit.service.ts`, `dto/category-limit.dto.ts`, `index.ts`; `src/modules/category-group/category-group-membership.ts` (import of `lockCategories`)
- Test: create `limit-rule.int-spec.ts`; modify `limit-versions.spec.ts`, `group-limit.int-spec.ts`, `category-limit-groups.int-spec.ts`

**Interfaces:**

- Consumes: `lockTarget`, `TARGETS`, `LimitScope`, `LockedTarget`, `limitPeriodStart(type, date)`.
- Produces:

```ts
// limit-versions.ts — planLimitChange uses it for its own delete and update
endVersionsAt(versions: LimitVersion[], start: string): Pick<LimitPlan, 'delete' | 'update'>
// limit-rows.ts
toVersion(row: CategoryLimit): LimitVersion
applyPlan(tx, rows: CategoryLimit[], plan: LimitPlan, newRow: () => CategoryLimit): Promise<CategoryLimit[]>
endRows(tx: EntityManager, rows: CategoryLimit[], start: string): Promise<void>
// limit-target.ts, exported from index.ts
lockCategories(tx: EntityManager, ids: string[]): Promise<void>
// limit-rule.ts
lockHouseholdLimits(tx: EntityManager, householdId: string): Promise<void>
lockForSet(tx: EntityManager, scope: LimitScope): Promise<LockedTarget>
settleSetConflicts(tx: EntityManager, scope: LimitScope, start: string, replaceIds: string[]): Promise<void>
type LimitConflictReason   // the three values, a string union
// dto/replace-limit-ids.ts
ReplaceLimitIds(): PropertyDecorator
// UpdateCategoryLimitDto (so CreateCategoryLimitDto too): replace_limit_ids?: string[]
// WriteCategoryLimitOptions: replaceLimitIds?: string[]
```

- [ ] **Step 1: Move code without changing behaviour.** `applyPlan`, `toVersion`, `toDto` and `lockCategories` go to the files above, with their comments.

- [ ] **Step 2: Run** `npm run type-check && npm run arch && npm run test:e2e -- src/modules/category-limit src/modules/category-group` — Expected: PASS.

- [ ] **Step 3: Write the failing unit test** in `limit-versions.spec.ts`:

```ts
it('endVersionsAt closes what crosses the day and drops what starts later', () => {
  const v = (id: string, from: string, to: string | null): LimitVersion => ({
    id, effective_from: from, effective_to: to,
    period_type: LimitPeriodType.MONTHLY, amount: 1, currency: Currency.EUR,
  });
  expect(
    endVersionsAt(
      [
        v('past', '2026-01-01', '2026-11-01'),
        v('crosses', '2026-10-01', '2026-12-01'),
        v('open', '2026-09-01', null),
        v('on', '2026-11-01', null),
      ],
      '2026-11-01',
    ),
  ).toEqual({
    delete: ['on'],
    update: [
      { id: 'crosses', effective_to: '2026-11-01' },
      { id: 'open', effective_to: '2026-11-01' },
    ],
  });
});
```

- [ ] **Step 4: Write the failing int tests.** `limit-rule.int-spec.ts` uses `CategoryLimitService`, one user, a fresh household per test, `NOW = 2026-11-15T10:00:00Z`; groups, categories and starting limits are inserted in SQL, as in `category-limit-groups.int-spec.ts`. "Nothing written" compares all rows of `category_limits` and `category_limit_carry_stops` of the household before and after.

| Test | Setup → assertion |
| --- | --- |
| `a group whose categories have limits` | `Bread`, `Dairy` in the group, MONTHLY 100 open from `2026-10-01`; `createForGroup` MONTHLY 400 → `ConflictException`, response `statusCode` 409, `reason` `group_has_category_limits`, `conflicts` = the two limits exactly as `list` shows them; nothing written |
| `a category whose group has a limit` | `create` on `Bread` → `category_in_limited_group`, `conflicts` = the group's limit; nothing written |
| `a limit that ended on the start does not conflict` | `Bread` limit `2026-09-01`–`2026-11-01`; `createForGroup` MONTHLY → created |
| `a removed limit still in force` | `Bread` limit removed at `NOW` (runs to `2026-12-01`): 409; with its id → created, `Bread` ends on `2026-11-01` |
| `a change of type that reaches back` | group MONTHLY open from `2026-11-01`, `Bread` `2026-02-01`–`2026-11-01`; `updateForGroup` MONTHLY 450 passes; YEARLY → 409 with `Bread`'s limit |
| `limits that are not in the way` | a deleted category of the group and a category of another group have open limits → `createForGroup` passes |
| `404 and the second limit come first` | group with an open limit and a limited category: `createForGroup` → 409 without `reason`; `updateForGroup` of a group with no limit and a limited category → `NotFoundException` |
| `replaces the limits of the categories` | ids of `Bread` (from `2026-10-01`) and `Dairy` (from `2026-11-01`) → group MONTHLY 400 from `2026-11-01`; history: `Bread` `2026-10-01`–`2026-11-01`, `Dairy` has no version; a limited category outside the group is unchanged |
| `replaces the limit of the group` | group open from `2026-10-01`; `create` on `Bread` with its id → group ends on `2026-11-01`, `Bread` open from `2026-11-01`, `Dairy` has no limit |
| `ends a yearly limit at the start of the month` | `Bread` YEARLY from `2026-01-01`; group MONTHLY with its id → `Bread` `2026-01-01`–`2026-11-01` |
| `lists every version a yearly limit covers` | `Bread` versions `2025-06-01`–`2026-03-01`, `2026-03-01`–open; group YEARLY → 409 with both; with both ids → first ends on `2026-01-01`, second is gone |
| `an incomplete confirmation changes nothing` | two conflicts, one id → 409 listing both; nothing written |
| `an old confirmation does not cover a changed limit` | 409 gives `Bread`'s id; `update` `Bread` to 120; repeat with the old id → 409 with the new id; nothing written |
| `extra ids are harmless` | `Bread`'s id plus an unknown id and the id of another household's limit → created; that other limit is unchanged |
| `accepts ids in upper case` | `Bread`'s id in upper case → created |
| `going back in the same period continues the balance` | `Bread` from `2026-10-01` replaced by the group, then `create` on `Bread` with the group's id → `Bread` `2026-10-01`–`2026-11-01` and `2026-11-01`–open, no marks for `Bread`, the group has no version |
| `two requests at once` | 5 rounds, fresh group and `Bread`: `createForGroup` and `create` in `Promise.allSettled` → exactly one rejected, with one of the two reasons |
| `locks the group before the category` | another transaction holds `Bread` FOR UPDATE; start `create` on `Bread`; once a backend waits on a lock, `select … from category_groups where id = ? for update skip locked` returns no row; release → created |
| `no deadlock with deleting the category` | `Bread` limited; `createForGroup` with its id and `CategoryService`-equivalent delete (`writeCategoryLimit` `remove`, then `deleted_at`, in one transaction) at once, 5 rounds → no rejection has code `40P01`; afterwards no live category of the group has a version in force on `NOW` |

- [ ] **Step 5: Change the three tests that set both limits:**
  - `group-limit.int-spec.ts`, `a limit of the group does not touch the category's, nor the other way`: the category is in another group.
  - `category-limit-groups.int-spec.ts`, `lists groups first`: `Aaa` is ungrouped.
  - same file, `hides limits of a deleted group`: `Inside` gets its limit while ungrouped, then joins the group in SQL.

- [ ] **Step 6: Run** `npm test -- limit-versions` and `npm run test:e2e -- src/modules/category-limit` — Expected: FAIL, `endVersionsAt` is not exported; the rule tests get no `ConflictException`.

- [ ] **Step 7: Implement.**
  - `lockHouseholdLimits`: `select pg_advisory_xact_lock(hashtext('household-limits:' || ?))`, as in `lockUserHouseholds`.
  - `lockForSet`: the household lock; for a category, read its `group_id` and lock that live group FOR UPDATE if there is one; then `lockTarget`.
  - `settleSetConflicts`: for a group, first `lockCategories` of its live categories. Read the versions in the way with `refresh`, populated `category` and `group`, where `effective_to` is null or after `start`; for a group those of its live categories, for a category those of its live group; order by target name, then `effective_from`. None → return. Any id not in `replaceIds` (compared in lower case) → `ConflictException` with the body of the spec. Otherwise `endRows`.
  - `endRows` applies `endVersionsAt` through `applyPlan` with no insert.
  - `writeLimit`: a `set` locks with `lockForSet`, a `remove` with `lockTarget` as now. After the open-version checks a `set` calls `settleSetConflicts` with `limitPeriodStart(change.period_type, opts.today)` and `opts.replaceLimitIds ?? []`.
  - `CategoryLimitService` passes `dto.replace_limit_ids ?? undefined` in all four set methods.
  - `ReplaceLimitIds`: `IsOptional`, `IsArray`, `ArrayMaxSize(1000)`, `ArrayUnique`, `IsUUID('4', { each: true })`, `ApiPropertyOptional`: "Ids of the limits from a 409's `conflicts` to end at the start of the new limit's period".

- [ ] **Step 8: Run** the commands of Step 6, then `npm run verify` — Expected: PASS.

- [ ] **Step 9: Commit** `feat(category-limit): a limit is on a group or on its categories (HAN-169)`

---

### Task 2: The rule for moving categories

**Files:**

- Modify: `src/modules/category-limit/limit-rule.ts`, `src/modules/category-limit/index.ts`
- Modify: `src/modules/category-group/category-group-membership.ts`, `category-group.service.ts`, `category-group.controller.ts`, `dto/assign-categories.dto.ts`
- Test: create `src/modules/category-group/category-group-move-limit.int-spec.ts`

**Interfaces:**

- Consumes: `lockHouseholdLimits`, `endRows`, the confirmation check of Task 1, `ReplaceLimitIds`. `index.ts` starts exporting `lockHouseholdLimits` and `ReplaceLimitIds` here, with their first outside use: knip rejects unused exports.
- Produces:

```ts
// limit-rule.ts, exported from category-limit/index.ts
interface GroupMove { householdId: string; groupId: string; categoryIds: string[]; today: string }
settleMoveConflicts(tx: EntityManager, move: GroupMove, replaceIds: string[]): Promise<void>
// category-group-membership.ts: beforeChange gets the locked categories, still in their old groups
changeCategoriesGroup(tx, where, group, beforeChange?: (categories: Category[]) => Promise<void>): Promise<Category[]>
// category-group.service.ts; present calls with three arguments stay valid
assignCategories(id: string, householdId: string, categoryIds: string[],
  opts?: { replaceLimitIds?: string[]; now?: Date }): Promise<CategoryGroupWithCategoriesDto>
// AssignCategoriesDto: replace_limit_ids?: string[]
```

- [ ] **Step 1: Write the failing tests**, same setup as Task 1, `NOW = 2026-11-15T10:00:00Z`:

| Test | Setup → assertion |
| --- | --- |
| `a limited category into a limited group` | both MONTHLY open from `2026-10-01`; → 409 `move_conflicts_with_group_limit`, `conflicts` = the category's limit; its group and all limits unchanged |
| `moves nothing when one category conflicts` | a free and a limited category → 409 with the one limit; neither moved |
| `limits that do not conflict` | `it.each`: limited category → group without a limit; free category → limited group; category limit `2026-03-01`–`2026-11-01` → group YEARLY from `2026-01-01`; all moved, limits unchanged |
| `a removed limit still in force` | category limit `2026-10-01`–`2026-12-01` → 409 |
| `categories already in the group are skipped` | a pair written in SQL: limited category in the limited group; assigning it again passes, limits unchanged |
| `replaces the limit of the category` | group MONTHLY; with the id → moved, category limit ends on `2026-11-01`, the group's limit unchanged |
| `ends the limit at the start of the group's period` | group YEARLY from `2026-01-01`; category versions `2025-06-01`–`2026-03-01`, `2026-03-01`–open → 409 lists both; with both ids → the first ends on `2026-01-01`, the second is gone, the category moved |
| `an unknown category comes first` | a conflicting and an unknown category → `NotFoundException`, nothing moved |
| `a limit and a move at once` | 5 rounds: free category, limited group; `CategoryLimitService.create` on the category and `assignCategories` → exactly one rejected, with `category_in_limited_group` or `move_conflicts_with_group_limit` |
| `no deadlock with deleting the group` | 5 rounds: `CategoryLimitService.create` on a category in the group (no group limit) and `CategoryGroupService.remove` → both fulfilled |

- [ ] **Step 2: Run** `npm run test:e2e -- src/modules/category-group` — Expected: FAIL, the moves pass without a conflict.

- [ ] **Step 3: Implement.**
  - `settleMoveConflicts`: the group's version in force on `today`; none → return. Of `categoryIds`, those with a version in force on `today`; none → return. Their versions with `effective_to` null or after `limitPeriodStart(<the group version's type>, today)` are the conflicts; confirm or throw as in Task 1, then `endRows` at that start.
  - `changeCategoriesGroup` calls `beforeChange` after the second read, before it sets `group`.
  - `assignCategories`: in `beforeChange` first the present check for missing ids (404), then `settleMoveConflicts` for the categories whose `group?.id` is not the target.
  - `assignCategories`, `removeCategory` and `remove` call `lockHouseholdLimits` before `lockGroup`.
  - The controller passes `{ replaceLimitIds: dto.replace_limit_ids }`.

- [ ] **Step 4: Run** the same command, then `npm run verify` — Expected: PASS, the membership tests unchanged.

- [ ] **Step 5: Commit** `feat(category-group): moving a category respects the limit of the group (HAN-169)`

---

### Task 3: HTTP contract and docs

**Files:**

- Create: `src/modules/category-limit/dto/limit-conflict.dto.ts`
- Modify: `src/modules/category-limit/decorators/api-responses.decorator.ts`, `src/modules/category-limit/index.ts`, `src/modules/category-group/decorators/api-responses.decorator.ts`
- Modify: `docs/frontend-households-integration.md` (§7)
- Test: `test/category-limits.e2e-spec.ts`, `test/category-groups.e2e-spec.ts`

**Interfaces:**

- Consumes: `LimitConflictReason`, `replace_limit_ids` in the three bodies.
- Produces, exported from `category-limit/index.ts`:

```ts
class LimitConflictDto { statusCode: number; message: string; reason?: LimitConflictReason; conflicts?: CategoryLimitDto[] }
```

- [ ] **Step 1: Write the tests** (Tasks 1 and 2 already wired the routes, so only wiring mistakes can fail here):

| File, test | Assertion |
| --- | --- |
| limits, `answers 409 with the limits in the way, then replaces them` | category in the group, limited: `POST groups/:id` → 409, body `toEqual` `{ statusCode: 409, message: expect.any(String), reason: 'group_has_category_limits', conflicts: [the category's limit as GET shows it] }`; the same body + `replace_limit_ids: conflicts.map(id)` → 201; `GET` lists only the group's limit |
| limits, the same for a category and `PUT` | limited group: `POST` on its category → `category_in_limited_group`, with the id → 201; then `PUT` of the category with `replace_limit_ids: []` → 200 |
| limits, `answers 400 for bad replace_limit_ids` | `it.each`: not an array, `['abc']`, a repeated id, 1001 ids |
| limits, `accepts ids in upper case` | upper-case id → 201 |
| groups, `answers 409 for a limited category, then moves it` | `PUT …/categories` → 409 `move_conflicts_with_group_limit`, category still ungrouped; with the id → 200, the category is a member |

- [ ] **Step 2: Run** `npm run test:e2e -- test/category-limits.e2e-spec.ts test/category-groups.e2e-spec.ts` — Expected: PASS; a failure is a bug of Task 1 or 2, fix it there.

- [ ] **Step 3: Swagger.** 409 of type `LimitConflictDto` on `POST` and `PUT` of limits and on `PUT …/categories`. Each description names its reasons and says to repeat with `replace_limit_ids`; the one of `POST` adds that "already has a limit; use PUT" comes without `reason`. `conflicts` says these limits end at the start of the new limit's period, versions starting later are deleted, and replacing a group's limit leaves its other categories without one.

- [ ] **Step 4: Docs.** In §7 the category limits row points to a new short part "Group or category limit" under the table: the three reasons, the body, `replace_limit_ids`, the two warnings from Step 3, and a new 409 when the limits changed meanwhile.

- [ ] **Step 5: Run everything:** `npm run verify`, `npm run migration:drift`, then `npm run test:e2e` — Expected: all green, no drift. A failure that also happens on `origin/dev` is reported, not hidden.

- [ ] **Step 6: Commit** `feat(category-limit): document the group or category rule (HAN-169)`
