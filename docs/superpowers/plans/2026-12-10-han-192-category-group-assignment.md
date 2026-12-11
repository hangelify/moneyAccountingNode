# HAN-192 Category Group Assignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put categories into a group, take one out, and show `group` in every category and sub-category response.

**Architecture:** Two new routes in `src/modules/category-group/`. Every change of a category's group goes through one function there, which locks the categories in `id` order. `category` and `sub-category` get one response mapper each, so `group` is added in one place per module. No migration.

**Tech Stack:** NestJS, MikroORM (PostgreSQL), class-validator, Jest + supertest.

**Spec:** `docs/superpowers/specs/2026-12-10-han-192-category-group-assignment-design.md`

## Global Constraints

- Branch `feat/han-192-category-group-assignment` (stacked on `feat/han-191-category-groups-crud`). Commits end with `(HAN-192)` in the subject and the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- `PUT …/categories` **adds**: categories already in the group and not in the list stay.
- All or nothing: one foreign, deleted or unknown category → 404 and no category moves.
- `category_ids`: 1–100 uuids, no repeats, else 400.
- Lock order: the group row `FOR UPDATE`, then its categories by ascending `id` `FOR NO KEY UPDATE` (was `FOR UPDATE`; changed after the final review, see the spec).
- `group: { id: string; name: string } | null`; `null` also when the group is deleted. `GET /categories/recent` does not change.
- No limit check (HAN-169), no bill line update (HAN-200), no `group_id` in category create/update bodies.
- Modules import each other only through `index.ts`; no import cycles; knip forbids unused exports.
- `npm run verify` stays green. Known e2e failure, not ours: `bill-batch.e2e` (HAN-236).

## Review Focus

1. The group is deleted while categories are being moved into it → no category is left on the deleted group (Task 2, int test).
2. Two requests list the same categories in opposite order → locks are taken by `id`, no deadlock (Task 2, int test).
3. A category is renamed with `PUT /categories/:id` → the answer still has its group with a name, not `null` or a nameless object (Task 1).
4. A category id sent in upper case → it moves, not a false 404 (Task 2).
5. A category already in the target group is sent again with a new one → 200, and its `updated_at` does not change (Task 2).

---

### Task 1: `group` in category and sub-category responses

**Files:**
- Create: `src/modules/category-group/category-group-ref.ts`, `src/modules/category/category-mapper.ts`, `src/modules/sub-category/sub-category-mapper.ts`
- Modify: `src/modules/category-group/dto/category-group-response.dto.ts`, `src/modules/category-group/index.ts`
- Modify: `src/modules/category/category.service.ts`, `src/modules/category/dto/category-base-response.dto.ts`
- Modify: `src/modules/sub-category/sub-category.service.ts`, `src/modules/sub-category/dto/sub-category-response.dto.ts`, `src/modules/sub-category/index.ts`
- Test: create `test/category-group-in-responses.e2e-spec.ts`

**Interfaces:**
- Consumes: `Category.group` (HAN-190), `POST/DELETE /category-groups` (HAN-191).
- Produces, exported from `category-group/index.ts` as values:
  - `class CategoryGroupRefDto { id: string; name: string }` (with `@ApiProperty`)
  - `toCategoryGroupRef(group: CategoryGroup | null | undefined): CategoryGroupRefDto | null` — `null` for no group and for `deleted_at` set.
- Produces: `group: CategoryGroupRefDto | null` on `CategoryBaseResponseDto` (inherited by `CategoryResponseDto`) and on `SubCategoryResponseDto`, documented as `@ApiProperty({ type: CategoryGroupRefDto, nullable: true })`.
- Produces: `toCategoryBase(category: Category): CategoryBaseResponseDto` (internal to `category`); `toSubCategoryDto(subCategory: SubCategory): SubCategoryResponseDto`, exported from `sub-category/index.ts` because `getCategory` uses it.

- [ ] **Step 1: Write the failing e2e tests.** Setup as in `test/category-groups.e2e-spec.ts` (`createTestApp`, `resetThrottling` + `registerUser` per test). Put a category in a group with SQL, `update categories set group_id = ? where id = ?`: the endpoint comes in Task 2. With `const ref = { id: group.id, name: 'Groceries' }` and a category `Bread X` with a sub-category `Rye X`, both in the group:

```ts
it('GET /categories has the group, and null without one')
  // Bread X: group toEqual(ref); another category: group toBeNull()
it('GET /categories/:id has it on the category and its sub-categories')
  // body.group and body.sub_categories[0].group toEqual(ref)
it('PUT /categories/:id keeps it in the answer')      // { name: 'Bread Y' } → body.group toEqual(ref)
it('POST /categories and /categories/bulk answer group: null')
it('GET /sub-categories and /sub-categories/:id have the group of the category')
it('POST, bulk POST and PUT of a sub-category answer the group of the category')
it('is null everywhere after the group is deleted')   // DELETE group → both lists: null
it('is null for a category that points to a deleted group')
  // SQL: update category_groups set deleted_at = now() → both lists: null
it('GET /categories/recent has no group')
  // confirmed bill line on Bread X; body[0].category toEqual({ id, name })
```

- [ ] **Step 2:** `npm run test:e2e -- category-group-in-responses` → FAIL (`group` is `undefined`); the `recent` test already passes.
- [ ] **Step 3: Implement.** Replace every response literal in both services with the mapper. Populate the group on every read that answers a category, or the name is missing: `['group']` for the list and update, `['subCategories', 'group']` for `getCategory`, `['category.group']` for sub-category reads, `['group']` in `verifyCategoryBelongsToHousehold`. New categories have no group, so the mapper gives `null`. `getCategory` still drops deleted sub-categories.
- [ ] **Step 4:** Same command → PASS. Then `npm run test:e2e -- soft-delete-consistency category-seed-defaults name-uniqueness` → PASS and `npm run verify` → PASS.
- [ ] **Step 5:** Commit `feat(category): group in category and sub-category responses (HAN-192)`.

### Task 2: Assign categories to a group and take one out

**Files:**
- Create: `src/modules/category-group/category-group-membership.ts`, `src/modules/category-group/dto/assign-categories.dto.ts`
- Modify: `src/modules/category-group/category-group.service.ts`, `category-group.controller.ts`, `decorators/api-responses.decorator.ts`
- Test: modify `test/category-groups.e2e-spec.ts`; create `src/modules/category-group/category-group-membership.int-spec.ts`

**Interfaces:**
- Consumes: `CategoryGroupWithCategoriesDto` (HAN-191); `group` in `GET /categories` (Task 1).
- Produces: `changeCategoriesGroup(tx: EntityManager, where: FilterQuery<Category>, group: CategoryGroup | null): Promise<Category[]>` — locks the matching categories in `id` order (see Global Constraints), sets `group` on each, returns them. Runs in the caller's transaction, does not flush. Its comment says that every change of a category's group goes through it, and that the caller locks the group first.
- Produces: `AssignCategoriesDto { category_ids: string[] }` — `@IsArray @ArrayMinSize(1) @ArrayMaxSize(100) @ArrayUnique() @IsUUID('4', { each: true })`, Swagger as `MoveBillsDto.bill_ids`.
- Produces in `CategoryGroupService`:
  - `assignCategories(id: string, householdId: string, categoryIds: string[]): Promise<CategoryGroupWithCategoriesDto>`
  - `removeCategory(id: string, householdId: string, categoryId: string): Promise<void>`
- Errors (`NotFoundException`): the existing `Category group with ID ${id} not found`; `Categories not found: ${missing.join(', ')}`; `Category with ID ${categoryId} is not in this group`.

- [ ] **Step 1: Write the failing e2e tests** in `test/category-groups.e2e-spec.ts`, describes `PUT :id/categories` and `DELETE :id/categories/:categoryId`:

```ts
it('adds ungrouped categories and keeps the ones already there')
  // Dairy X in the group; PUT [Fruits X, Bread X] → 200, body.id = group.id,
  // body.categories names toEqual(['Bread X', 'Dairy X', 'Fruits X'])
it('moves a category out of its old group')           // GET: old group [], new group [it]
it('sending a category again changes nothing for it')
  // PUT [bread], then PUT [bread, fruits] → 200; updated_at of Bread X is the same
it('a move changes updated_at of the category')
it('accepts an id in upper case')                     // bread.toUpperCase() → 200, moved
it.each([['unknown', …], ['deleted', …], ["another household's", …]])
  ('answers 404 for a %s category and moves nothing')
  // PUT [bread, bad] → 404, message contains bad; Bread X still ungrouped
it('answers 404 for an unknown or deleted group')
it.each([['an empty list', []], ['101 ids', …], ['a repeated id', …], ['a non-uuid', ['abc']], ['no list', undefined]])
  ('answers 400 for %s')

it('makes the category ungrouped')                    // 204; GET: in ungrouped; other members stay
it('answers 404 for a category of another group and leaves it there')
it('answers 404 for an ungrouped, unknown or deleted category')
it('answers 404 for an unknown or deleted group')
```

In the existing `DELETE` describe add `it('changes updated_at of the categories it ungroups')`.

- [ ] **Step 2: Write the failing int tests** in `category-group-membership.int-spec.ts`. Connection, user and household setup as in `src/modules/category/soft-delete-consistency.int-spec.ts`; service is `new CategoryGroupService(orm.em.fork())`. To wait for a blocked query, poll `pg_stat_activity` for `wait_event_type = 'Lock'`, as `waitFor` in `household-shared-delete-concurrency.int-spec.ts`.

```ts
it('leaves no category on a group deleted during the move')
  // a test transaction holds FOR UPDATE on category c
  // start assignCategories(g, h, [c]); wait until it is blocked
  // start remove(g, h); give it 300 ms; commit the test transaction
  // both fulfilled; c.group_id is null, g.deleted_at is set
it.each([['a move'], ['a group delete']])('%s locks categories by id')
  // [a, b] sorted by id; the test transaction holds FOR UPDATE on a
  // start assignCategories(g, h, [b, a]) or remove(g, h) with both in g; wait until blocked
  // `select id from categories where id = b for update skip locked` from a third
  // connection returns b: the waiter has not locked b yet
it('ungroups deleted categories of a deleted group too')
```

- [ ] **Step 3:** `npm run test:e2e -- category-groups category-group-membership` → the new tests FAIL (404 for the missing routes, missing methods).
- [ ] **Step 4: Implement.**
  - All three writes run in `this.em.fork().transactional(…)` and start by locking the live group of the household `FOR UPDATE`; extract this from `remove` into one private helper.
  - `assignCategories`: lower-case the ids, call `changeCategoriesGroup` with `{ id: { $in: ids }, household, deleted_at: null }`, throw if any id did not come back (the rollback undoes the rest), flush, then answer the group with its live categories by `name`.
  - `removeCategory`: `changeCategoriesGroup` with `{ id: categoryId, household, group: id, deleted_at: null }` and `null`; nothing came back → 404.
  - `remove`: replace `nativeUpdate` with `changeCategoriesGroup(tx, { group: id }, null)`, with no `deleted_at` filter.
  - Controller: `@Put(':id/categories')` 200, `@Delete(':id/categories/:categoryId')` 204, `ParseUUIDPipe` on both params, Swagger decorators for 200/204, 400, 401, 403, 404.
- [ ] **Step 5:** Same command → PASS; `npm run verify` → PASS.
- [ ] **Step 6:** Commit `feat(category-group): assign categories to a group and take them out (HAN-192)`.

### Task 3: Household isolation and the full run

**Files:**
- Modify: `test/household-isolation.e2e-spec.ts`

**Interfaces:**
- Consumes: both routes of Task 2; `r.group` and `r.category` of `createResources`.

- [ ] **Step 1:** Add to `scopedRoutes`: `put` `${h}/category-groups/${r.group}/categories` and `delete` `${h}/category-groups/${r.group}/categories/${r.category}`. Under "another household's record ids" add `it('category-groups: foreign groups and categories answer 404')`: alice, in her own household, calls `PUT` on bob's group with her category, `PUT` on her group with bob's category, and `DELETE` on bob's group with bob's category → 404 each; then `expectBobsDataIntact()`.
- [ ] **Step 2:** `npm run test:e2e -- household-isolation` → PASS (guards and Task 2 already enforce it).
- [ ] **Step 3:** `npm run verify` and `npm run test:e2e` → PASS, except the known `bill-batch.e2e` failures (HAN-236).
- [ ] **Step 4:** Commit `test(category-group): household isolation of category assignment (HAN-192)`.
