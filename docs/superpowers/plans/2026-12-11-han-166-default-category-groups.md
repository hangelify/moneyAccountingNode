# HAN-166 Default category groups — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every budget, new or existing, has the nine default category groups with the default categories in them.

**Architecture:** `defaults.ts` names the groups and gives every default category one. `seedForHousehold` creates the missing groups before it seeds categories. One data migration does the same for existing budgets from its own frozen copy of the table.

**Tech Stack:** NestJS, MikroORM 7, PostgreSQL 16, Jest int/e2e specs (`test/jest-e2e.json`).

**Spec:** `docs/superpowers/specs/2026-12-11-han-166-default-category-groups-design.md`

## Global Constraints

- Group keys, names, order and categories: exactly the table in the spec, "Группы". Nine groups, 24 categories.
- No schema change, no API change, the schema snapshot does not change.
- Never bring back a deleted group; never move a category that is in a group; an existing category only joins a group created in the same run.
- Names compare case-insensitively.
- Other modules are imported through their `index.ts` only. No new `eslint-disable`, no edits to check settings or baselines.
- Run one spec: `npm run test:e2e -- <path>`. It drops and recreates `accounting_e2e` on `DB_HOST:DB_PORT`. If port 5432 belongs to another project's container, start a throw-away `postgres:16` on another port and set `DB_PORT`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. The user renamed the group Groceries to Food: seeding makes no second Groceries, and a restored Bread joins Food. Task 1, `follows the key of a renamed group`.
2. Two seeds of a budget without groups run at once: nine groups, no error. Task 1, `two seeds at once…`.
3. The user's own Groceries has a limit and so does the ungrouped Bread: seeding succeeds, Bread stays ungrouped, both limits stay. Task 1, `adopts a group…`.
4. A category has a limit and the budget has no groups: it joins its new group and the limit is unchanged. Task 1, `groups the categories of a budget without groups`.
5. A budget copy holds a deleted group with a default key: the migration does not recreate it. Task 2, `leaves deleted groups deleted`.

---

### Task 1: Seed the groups with the categories

**Files:**

- Modify: `src/modules/category/defaults.ts`, `src/modules/category/index.ts`
- Create: `src/modules/category/default-groups.ts`
- Modify: `src/modules/category/category-defaults.service.ts`
- Modify: `src/modules/category/category.controller.ts` (Swagger summary of `seed-defaults`)
- Modify: `src/modules/category-group/index.ts`
- Modify: `docs/frontend-households-integration.md` (section 5.1 and the checklist)
- Test: `src/modules/category/category-defaults.service.int-spec.ts`, `test/household-lifecycle.e2e-spec.ts`
- Test data: `test/utils/app.ts`, `test/category-groups.e2e-spec.ts`, `test/category-group-in-responses.e2e-spec.ts`, `test/category-limits.e2e-spec.ts`, `test/household-isolation.e2e-spec.ts`

**Interfaces:**

- Consumes: `lockHouseholdLimits(tx, householdId)` and `lockCategories(tx, ids)` from `../category-limit`; `changeCategoriesGroup(tx, where, group)` from `../category-group` (export it from that `index.ts`).
- Produces, in `defaults.ts`:

```ts
export const DEFAULT_CATEGORY_GROUPS = [
  { key: 'groceries', name: 'Groceries' },
  // … the spec's table, in its order
] as const;
export type DefaultGroupKey = (typeof DEFAULT_CATEGORY_GROUPS)[number]['key'];
// DefaultCategoryNode gains the required field:
//   group: DefaultGroupKey;
```

- Produces, in `default-groups.ts`:

```ts
export interface SeededGroups {
  /** The live group of each default key; a deleted or blocked one is absent. */
  byKey: ReadonlyMap<DefaultGroupKey, CategoryGroup>;
  /** Keys of the groups this call created. */
  created: ReadonlySet<DefaultGroupKey>;
}
export async function seedDefaultGroups(
  tx: EntityManager,
  householdId: string,
): Promise<SeededGroups>;
```

- `SeedCounts` gains `groupsCreated: number`; `seedForHousehold` keeps its signature. Add the field to the doubles in `auth.service.spec.ts` and `household.service.spec.ts`. `index.ts` of `category` also exports `DEFAULT_CATEGORY_GROUPS`, for Task 2's test.

- [ ] **Step 1: Write the failing int tests.** In `category-defaults.service.int-spec.ts` add `describe('groups')`. Helper `groupsOf(householdId)` returns all groups by `sort_order`, each `{ key, name, sort_order, deleted, categories }` with the sorted names of its live categories; helper `ungrouped(householdId)` returns the sorted names of live categories with no group. `expected` is built from `DEFAULT_CATEGORY_GROUPS` and `DEFAULT_CATEGORY_TREE`.

| Test                                                 | Setup                                                                                                                                 | Assertions                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `puts every default category in its group`           | new budget, seed                                                                                                                      | `groupsOf` equals `expected` with `sort_order` 0–8; keys are literally `['groceries','eating_out','household_chemicals','home','health','pets','clothing_leisure','electronics','other']`; `household_chemicals` holds `['Cosmetics & Skin Care','Household & Domestic Goods','Household Chemicals','Personal Hygiene']`; `ungrouped` is `[]`; `groupsCreated` is 9 |
| `changes nothing the second time`                    | seed twice                                                                                                                            | `groupsOf` is the same before and after, `groupsCreated` 0, no category's `updated_at` changed                                                                                                                                                                                                                                                                      |
| `keeps what the user changed`                        | seed; soft-delete `pets` and ungroup Cat Supplies; ungroup Dairy; move Bread to `home`; seed                                          | `pets` still deleted and no other group has its name; `ungrouped` is `['Cat Supplies','Dairy']`; Bread is in `home`                                                                                                                                                                                                                                                 |
| `puts a restored category in its live group`         | seed; soft-delete Bread, Cat Supplies and the group `pets`; seed                                                                      | the new Bread is in `groceries`; the new Cat Supplies is ungrouped                                                                                                                                                                                                                                                                                                  |
| `follows the key of a renamed group`                 | seed; rename `groceries` to `Food`; soft-delete Bread; seed                                                                           | one group with key `groceries`, named `Food`, holding Bread; no group named `Groceries`; `groupsCreated` 0                                                                                                                                                                                                                                                          |
| `adopts a group with a default name`                 | own group `GROCERIES`, `sort_order` 4, holding own category `Tea X`, with a MONTHLY limit; ungrouped Bread with a MONTHLY limit; seed | the group keeps its id, name and `sort_order` and has key `groceries`; `Tea X` is in it, Bread is ungrouped, the newly created Dairy is in it; the other eight have `sort_order` 5 + their place in the list; both limits unchanged                                                                                                                                 |
| `skips a group whose name another default group has` | seed; hard-delete `groceries`; rename `home` to `Groceries`; seed                                                                     | no group has key `groceries`; `home` is unchanged; its former categories are ungrouped                                                                                                                                                                                                                                                                              |
| `groups the categories of a budget without groups`   | `bread` (lower case) with a limit, `Tea X`, no groups; seed                                                                           | `bread` is in `groceries`, its limit unchanged; `Tea X` is ungrouped                                                                                                                                                                                                                                                                                                |
| `two seeds at once make one set of groups`           | budget with 24 categories and no groups; `Promise.all` of two seeds                                                                   | both resolve; `groupsOf` equals `expected`; `groupsCreated` adds up to 9                                                                                                                                                                                                                                                                                            |

- [ ] **Step 2: Run them.** `npm run test:e2e -- src/modules/category/category-defaults.service.int-spec.ts` — expected: FAIL to compile, `DEFAULT_CATEGORY_GROUPS` is missing.

- [ ] **Step 3: Implement the tree and `seedDefaultGroups`.** It reads all groups of the budget, deleted included, and applies the spec's table "Сид" in this order: adopt, then create. A created group's `sort_order` is the highest of the live groups + 1 (0 when there are none) + its place in the list. It flushes.

- [ ] **Step 4: Use it in `seedForHousehold`.** Order inside the transaction:
  1. `lockHouseholdLimits`, then the existing advisory lock;
  2. `seedDefaultGroups`;
  3. live categories with a default name and no group, whose key is in `created`: one `lockCategories` call with all their ids, then `changeCategoriesGroup` per group, then flush. One call, because copying a budget locks all categories by id and a lock per group could deadlock with it;
  4. the existing tree loop; a category it creates gets `byKey.get(node.group) ?? null`.

  Add the group count to the log line.

- [ ] **Step 5: Run the int spec.** Same command as Step 2 — expected: PASS, the old tests included.

- [ ] **Step 6: Cover the entry points.** In `household-lifecycle.e2e-spec.ts`, next to `creates a household with the default categories`, add `it.each` over the personal budget of a registered user and one from `POST /households`: `GET /category-groups` has the nine names in order, and `ungrouped` is `[]`.

- [ ] **Step 7: Fix the data of tests that need a budget without groups.** Add to `test/utils/app.ts`:

```ts
/** Leaves the household without groups; its categories become ungrouped. */
export async function removeDefaultGroups(
  app: NestExpressApplication,
  householdId: string,
): Promise<void>;
```

One hard `delete from category_groups`. Call it right after `registerUser` in the `beforeEach` of `category-groups` and `category-group-in-responses`, in the `beforeEach` of `of a group` in `category-limits`, and for both users in `household-isolation`. Change no assertion.

- [ ] **Step 8: Update the docs.** Swagger summary: `Seed (or restore) the default categories and their groups for the household. Idempotent.` In `docs/frontend-households-integration.md` replace the claim that a new household has no categories: it starts with the default categories in nine groups, and `seed-defaults` only restores missing ones. Fix the matching checklist line.

- [ ] **Step 9: Run the checks.** `npm run verify`, then `npm run test:e2e` — expected: both PASS (a `bill-batch.e2e` failure is the known HAN-236; confirm it fails on `dev` too).

- [ ] **Step 10: Commit.** `feat(category): default groups come with the default categories (HAN-166)`

---

### Task 2: Give existing budgets the groups

**Files:**

- Create: `src/migrations/Migration20261211130000_SeedDefaultCategoryGroups.ts`
- Test: `test/default-category-groups-migration.int-spec.ts`

**Interfaces:**

- Consumes: `DEFAULT_CATEGORY_GROUPS`, `DEFAULT_CATEGORY_TREE` from `../src/modules/category`, in the test only. The migration imports nothing from `src`.

- [ ] **Step 1: Write the failing tests.** Set up as in `test/unique-market-names.int-spec.ts`: each test in a transaction that is rolled back, `runMigration` executes `getQueries()`. Insert rows with SQL; assert only on the test's own budgets.

| Test                                          | Setup                                                                                                             | Assertions                                                                                                                                                                                                      |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `matches the default tree`                    | the 24 default categories                                                                                         | groups by `sort_order` (0–8), with key, name and categories, equal `DEFAULT_CATEGORY_GROUPS` and `DEFAULT_CATEGORY_TREE`. Comment: remove this test when the tree changes (HAN-53/54); never edit the migration |
| `leaves renamed and own categories ungrouped` | `bread`, `Cat` (renamed Cat Supplies), `Tea X`                                                                    | `bread` in `groceries` with a newer `updated_at`; the other two ungrouped with the same `updated_at`; all nine groups exist, `pets` is empty                                                                    |
| `groups deleted categories too`               | Dairy with `deleted_at`                                                                                           | it is in `groceries` and still deleted                                                                                                                                                                          |
| `skips deleted budgets`                       | budget with `deleted_at` and Bread                                                                                | no groups, Bread ungrouped                                                                                                                                                                                      |
| `keeps the user's groups`                     | own group `Mine`, `sort_order` 2, holding Bread; own group `home`, `sort_order` 3, empty; ungrouped Shopping Bags | Bread stays in `Mine`; `home` keeps its id, name and order and has key `home`; Shopping Bags is ungrouped; the created groups have `sort_order` 4 + their place in the list                                     |
| `leaves deleted groups deleted`               | deleted group with key `pets`; ungrouped Cat Supplies                                                             | the only `pets` group is the deleted one; Cat Supplies is ungrouped                                                                                                                                             |
| `changes nothing the second time`             | any of the above, run twice                                                                                       | all rows of `category_groups` and `categories` are the same after both runs                                                                                                                                     |

- [ ] **Step 2: Run them.** `npm run test:e2e -- test/default-category-groups-migration.int-spec.ts` — expected: FAIL, no such migration module.

- [ ] **Step 3: Write the migration.** Transactional; `up()` starts with the two `set local` timeouts. The table is two constants in the file, interpolated as `values` lists: `d(key, name, position)` and `m(name, key)`. Then two statements:

```sql
update category_groups g set template_key = d.key, updated_at = now()
from (values …) as d(key, name, position), households h
where h.id = g.household_id and h.deleted_at is null
  and g.deleted_at is null and g.template_key is null
  and lower(g.name) = lower(d.name)
  and not exists (select 1 from category_groups k
                  where k.household_id = g.household_id and k.template_key = d.key);

with created as (
  insert into category_groups (household_id, name, sort_order, template_key)
  select h.id, d.name,
         coalesce((select max(g.sort_order) + 1 from category_groups g
                   where g.household_id = h.id and g.deleted_at is null), 0) + d.position,
         d.key
  from households h cross join (values …) as d(key, name, position)
  where h.deleted_at is null
  on conflict do nothing
  returning id, household_id, template_key)
update categories c set group_id = created.id, updated_at = now()
from created join (values …) as m(name, key) on m.key = created.template_key
where c.household_id = created.household_id and c.group_id is null
  and lower(c.name) = lower(m.name);
```

`down()` is empty, with a comment saying why: the groups cannot be told from ones the user relies on, and deleting them would delete their limits. The header comment says the table is frozen on purpose.

- [ ] **Step 4: Run the tests.** Same command as Step 2 — expected: PASS.

- [ ] **Step 5: Check the migration.** On the throw-away database (`DB_NAME=accounting_e2e`, and the same `DB_*` as the tests): `npm run migration:check`, `npm run migration:drift`; after the commit in Step 7, `MIGRATIONS_BASE=origin/dev npm run migrations:lint`. Expected: all clean, `git status` shows no snapshot change.

- [ ] **Step 6: Run everything.** `npm run verify` and `npm run test:e2e` — expected: PASS, as in Task 1 Step 9.

- [ ] **Step 7: Commit.** `feat(category-group): existing budgets get the default groups (HAN-166)`
