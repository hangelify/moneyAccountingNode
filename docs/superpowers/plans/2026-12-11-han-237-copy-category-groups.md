# HAN-237 Copy category groups — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A copy of a budget has the source's category groups, their members, limits and "do not carry over" marks.

**Architecture:** `category_groups` joins the existing id-map mechanism of `household-copy.ts`. One statement per table still copies limits and marks, remapping whichever target is set. `copyForMembers` also locks the groups, so every copy of one delete is the same.

**Tech Stack:** NestJS, MikroORM 7 (raw SQL), PostgreSQL 16, Jest int-specs (`test/jest-e2e.json`).

**Spec:** `docs/superpowers/specs/2026-12-11-han-237-copy-category-groups-design.md`

## Global Constraints

- No migration, no API change.
- Deleted groups are copied and locked too.
- Lock order in `copyForMembers`: bills → groups → categories, each by id, `for share`.
- A limit or mark whose target is in no map is skipped; it never fails the delete.
- No new `eslint-disable`.
- Run one int-spec: `npm run test:e2e -- <path>`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A deleted group has the name of a live one: both are copied. Task 1, `copies groups…`.
2. An archived category is still in a group: its copy is in the copied group. Task 1, `copies groups…`.
3. A group and its category both have limits: neither copy's limit changes target. Task 1, `copies limits and marks of groups`.
4. A group limit is saved while the budget is being copied: all copies agree. Task 2, `a group limit write waits…`.
5. A group limit save already holds the group when the delete starts: no deadlock, no lost limit. Task 2, `no deadlock with a group limit write`.

---

### Task 1: Copy groups, their limits and marks

**Files:**

- Modify: `src/modules/household/household-copy-columns.ts`
- Modify: `src/modules/household/household-copy.ts`
- Test: `src/modules/household/household-copy.int-spec.ts`

**Interfaces:** `buildCopyMaps` and `copyHouseholdForMember` keep their signatures. `CopiedTable` gains `'category_groups'`.

- [ ] **Step 1: Write the failing tests.** Extend `seedRichHousehold` (and `Rich`) with:
  - live group `kitchen`: name `Kitchen`, `sort_order` 2, `template_key` `'groceries'`, holding `food` and the archived `old`;
  - deleted group `kitchenOld`: name `Kitchen`, `sort_order` 1, no key; `home` stays ungrouped;
  - limits of `kitchen`, MONTHLY EUR, by `a`: 400 for `2026-01-01`–`2026-06-01`, 450 from `2026-06-01` open; of `kitchenOld`: 50 for `2026-01-01`–`2026-02-01`;
  - a MONTHLY mark of `kitchen` at `2026-09-01`.

  Add `category_groups` to `counts`, `ids` and the empty-budget expectation (0). `richCounts` becomes `category_groups: 2`, `category_limits: 5`, `category_limit_carry_stops: 2`. In `remaps links inside the copy`, narrow the limit and mark queries with `and category_id is not null`.

  Replace `leaves copied categories without a group` and `leaves out limits and marks of groups` with:

| Test                                      | Assertion on the copy                                                                                                                                                                                                                        |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `copies groups with their categories`     | groups by `sort_order`: `['Kitchen', 1, null, deleted]`, `['Kitchen', 2, 'groceries', live]`; `Food` and `Old` have the id of the copy's live group, `Home` has `null`                                                                       |
| `copies limits and marks of groups`       | limits with a `group_id`, by `effective_from, amount`: 50 → the copy's deleted group; 400 and 450 → its live group, same periods, currency and `created_by_id` as the source, `category_id` null; one mark: live group, MONTHLY `2026-09-01` |
| `skips a limit whose target is in no map` | build the maps, then insert a group with a limit and a mark in the source by a second connection, then copy: resolves, counts equal `richCounts`                                                                                             |

`copies twice from one set of maps` already proves the copies share no row, through `ids`.

- [ ] **Step 2: Run** `npm run test:e2e -- src/modules/household/household-copy.int-spec.ts` — Expected: FAIL, `category_groups` is not a `CopiedTable`.

- [ ] **Step 3: Implement.**
  - Columns of `category_groups`: `id, household_id, name, sort_order, template_key, created_at, updated_at, deleted_at`. Drop the three "not copied yet" comments.
  - Add `category_groups` to `MAPPED`, to `FILL_MAPS` (all rows of the household) and first in `COPY_ORDER`; pass one more `source.id`.
  - `categories`: left join `map_category_groups`, `group_id` from the map.
  - `category_limits` and `category_limit_carry_stops`: left join both maps, `category_id` and `group_id` each from its map, and

```sql
where s.household_id = ? and num_nonnulls(c.new_id, g.new_id) = 1
```

- Update the comments: the maps listed by `buildCopyMaps`, and groups taken with their deleted rows.

- [ ] **Step 4: Run** the same command — Expected: PASS.

- [ ] **Step 5: Commit** `feat(household-copy): copies take groups of categories and their limits (HAN-237)`

---

### Task 2: Every copy sees the same group limits

**Files:**

- Modify: `src/modules/household/household.service.ts` (`copyForMembers`)
- Test: `src/modules/household/household-shared-delete-concurrency.int-spec.ts`

**Interfaces — Consumes:** Task 1's copy of group limits.

- [ ] **Step 1: Write the failing tests.** First move the trigger and advisory lock of `every copy takes the same snapshot of the budget` into a helper, used by that test and the new one:

```ts
/** Deletes `s`'s budget, running `whilePaused` between its two copies. */
async function deletePausedBetweenCopies(
  s: Shared,
  whilePaused: () => Promise<void>,
): Promise<DeleteHouseholdResponseDto>;
```

| Test                                       | Steps and assertion                                                                                                                                                                                                                                                        |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no deadlock with a group limit write`     | like `no deadlock with a limit write`, with a group: `holdThen` locks it `for update` and inserts its limit; both fulfilled, the limit is in each copy: `[1, 1]`                                                                                                           |
| `a group limit write waits for the copies` | `whilePaused` starts, without awaiting, a transaction that locks the group `for update` and inserts its limit, then waits until a backend has `wait_event_type = 'Lock' and wait_event <> 'advisory'`; after the delete the write fulfils; group limits per copy: `[0, 0]` |

- [ ] **Step 2: Run** `npm run test:e2e -- src/modules/household/household-shared-delete-concurrency.int-spec.ts` — Expected: both new tests FAIL with `timed out` (nothing waits for the group); the others PASS.

- [ ] **Step 3: Implement.** In `copyForMembers`, between the two locks, `select 1 from "category_groups" where "household_id" = ? order by "id" for share`. Its comment names the groups and says why they go before the categories: deleting a group and assigning categories lock in that order.

- [ ] **Step 4: Run** the same command — Expected: PASS.

- [ ] **Step 5: Run everything:** `npm run verify`, then `npm run test:e2e` — Expected: both green.

- [ ] **Step 6: Commit** `fix(household): copies of a budget agree on limits of groups (HAN-237)`
