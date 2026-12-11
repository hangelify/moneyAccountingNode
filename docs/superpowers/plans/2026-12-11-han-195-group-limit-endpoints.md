# HAN-195 Group limit endpoints — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Limits of category groups can be set, replaced, removed and listed over HTTP, and every limit answer carries its `target`.

**Architecture:** `CategoryLimitService` gets three methods for groups; they and the category methods share one private `write` that takes a `LimitScope` and calls `writeLimit` (HAN-194). `list` stays one query. The controller gets three routes under `groups/:groupId`.

**Tech Stack:** NestJS, MikroORM 7, PostgreSQL 16, class-validator, Jest int/e2e specs (`test/jest-e2e.json`).

**Spec:** `docs/superpowers/specs/2026-12-11-han-195-group-limit-endpoints-design.md`

## Global Constraints

- Node 24: `export PATH=~/.nvm/versions/node/v24.21.0/bin:$PATH`.
- No migration. No second copy of the write rules: every write goes through `writeLimit`.
- Signatures of `create`, `update`, `remove`, `list` and the category routes stay as they are.
- Only two existing tests change, both named in Task 1.
- Out of scope: `groups/:groupId/carry-over`, group rows in the report, the 409 "group or its categories" rule.
- No new `eslint-disable`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Nothing is pushed.

## Review Focus

1. A group is deleted while its closing limit still runs: the limit is gone from both lists, limits of its former categories stay. Task 1, `hides limits of a deleted group`.
2. A group and its own category both have limits: both are listed, each with its own target. Task 1, `lists groups first`.
3. A category id sent to the group route, or a group id to the category route: 404, nothing written. Task 2, `answers 404 for a category id`.
4. A client reuses the category body and sends `category_id` to the group route: 400, not silently ignored. Task 2, `answers 400`.
5. A group is renamed after its limit was set: the list shows the new name. Task 1, `shows the current name`.

---

### Task 1: Service and list

**Files:**

- Modify: `src/modules/category-limit/dto/category-limit.dto.ts`
- Modify: `src/modules/category-limit/category-limit.service.ts`
- Modify: `src/modules/category-limit/category-limit.int-spec.ts` (two tests)
- Create: `src/modules/category-limit/category-limit-groups.int-spec.ts`

**Interfaces:**

- Consumes: `writeLimit(tx, scope: LimitScope, change, opts)`, `LimitScope`, `LimitTarget`, `TARGETS`.
- Produces:

```ts
class LimitTargetDto { type: 'category' | 'group'; id: string; name: string }
// CategoryLimitDto: + target: LimitTargetDto; category_id, category_name: string | null;
// category_archived: boolean | null

interface GroupLimitScope { householdId: string; groupId: string }
createForGroup(scope: GroupLimitScope, userId: string, dto: UpdateCategoryLimitDto, now?: Date): Promise<CategoryLimitDto>
updateForGroup(scope: GroupLimitScope, userId: string, dto: UpdateCategoryLimitDto, now?: Date): Promise<CategoryLimitDto>
removeForGroup(scope: GroupLimitScope, userId: string, now?: Date): Promise<CategoryLimitDto>
```

- [ ] **Step 1: Write the failing tests.** In `category-limit.int-spec.ts`, the exact answer of the first test gains `target: { type: 'category', id: cat, name: 'Food limits' }`; delete `list leaves out limits of groups, with and without history` (its opposite is below). In the new file, set up one user and a fresh household per test, `NOW = 2026-11-15T10:00:00Z`:

| Test | Assertion |
| --- | --- |
| `creates, replaces and removes a limit of a group` | create 400 on 2026-10-10 answers exactly `target: { type: 'group', id, name }`, the three `category_*` fields `null`, MONTHLY, 400, EUR, from `2026-10-01`, `effective_to` null; update to 450 at `NOW` → from `2026-11-01`, open; remove at `NOW` → `effective_to` `2026-12-01`; history of the group: 400 `2026-10-01`–`2026-11-01`, 450 `2026-11-01`–`2026-12-01` |
| `refuses a second limit, and a change without one` | second create → `ConflictException`; update and remove on a group with none → `NotFoundException` |
| `lists groups first` | groups `Zoo` (sort 1), `Bar` (sort 2), `Alpha` (sort 2), categories `Aaa` (in `Zoo`) and `Bbb`, all with limits: without history `target.name` is `Zoo, Alpha, Bar, Aaa, Bbb` and `target.type` matches; with history, where `Zoo` has two versions, groups come in the same order before every category, and the versions of `Zoo` by `effective_from` |
| `hides limits of a deleted group` | group with a limit and a category with a limit inside; `CategoryGroupService.remove(groupId, household, NOW)`; both lists at `NOW` hold only the category's limit |
| `shows the current name` | rename the group in SQL after create; both lists answer the new name |

- [ ] **Step 2: Run** `npm run test:e2e -- src/modules/category-limit/category-limit` — Expected: FAIL, `createForGroup` does not exist and `target` is missing.

- [ ] **Step 3: Implement.**
  - DTO: `target` documented with `type: LimitTargetDto`; `type` is an enum `['category', 'group']`; the three `category_*` fields nullable, described as null for a limit of a group.
  - `toDto`: the target is the row's category or its group; a row with neither keeps throwing `InternalServerErrorException`.
  - `list`: populate `category` and `group`; leave out rows whose group has `deleted_at`, keep rows without a group; order by `group.sort_order`, `group.name`, `group.id` (PostgreSQL puts the null group of a category last), then the present category order, then `effective_from`.
  - `write(scope: LimitScope, change, opts)` calls `writeLimit`; the "no limit in force" error names the target by `TARGETS[...].label`.

- [ ] **Step 4: Run** the same command, then `npm run type-check` — Expected: PASS.

- [ ] **Step 5: Commit** `feat(category-limit): limits of groups in the service and the list (HAN-195)`

---

### Task 2: Routes, Swagger, docs

**Files:**

- Modify: `src/modules/category-limit/category-limit.controller.ts`
- Modify: `src/modules/category-limit/decorators/api-responses.decorator.ts`
- Modify: `docs/frontend-households-integration.md` (the "Category limits" row)
- Test: `test/category-limits.e2e-spec.ts`, `test/household-isolation.e2e-spec.ts`, `test/uuid-params.e2e-spec.ts`

**Interfaces:** Consumes Task 1's three methods. Produces `POST` (201), `PUT` (200), `DELETE` (200) on `/households/:hid/category-limits/groups/:groupId`; `POST` and `PUT` take `UpdateCategoryLimitDto`.

- [ ] **Step 1: Write the failing tests.**

| File, test | Assertion |
| --- | --- |
| limits, `sets, lists, replaces and removes a limit of a group` | `POST` 201 with `target` of the group and `category_id` null; second `POST` 409; `GET` holds it before the category's limit, whose `target` is the category; `PUT` 200 with the new amount; `DELETE` 200 with `effective_to` = `limitPeriodEnd`; `PUT` after that 404 |
| limits, `answers 400` for the group route | `it.each`: amount 0, `period_type: 'WEEKLY'`, extra `category_id`, extra `currency` |
| limits, `answers 404 for a category id` | `POST` and `PUT` of `groups/{categoryId}`, `PUT` of `/{groupId}` → 404; `GET` is empty |
| isolation, `scopedRoutes` | + the three group routes with `r.group` |
| isolation, `category-limits: a foreign group id answers 404` | `POST`, `PUT`, `DELETE` of Bob's group in Alice's household; Bob's data intact |
| uuid, route list | + `put` and `delete` of `category-limits/groups/abc` |

- [ ] **Step 2: Run** `npm run test:e2e -- test/category-limits.e2e-spec.ts test/household-isolation.e2e-spec.ts test/uuid-params.e2e-spec.ts` — Expected: FAIL, the group routes answer Nest's own 404 (`Cannot POST …`).

- [ ] **Step 3: Implement.** Three routes with `GROUP_ID_PARAM` and `ParseUUIDPipe`. The create/update/delete response decorators serve both targets: their 404 and 409 texts say "Category or category group". The list answer says limits of groups come first and those of deleted groups are left out. The docs row adds `POST|PUT|DELETE /groups/{groupId}` and the `target` field.

- [ ] **Step 4: Run** the same command — Expected: PASS.

- [ ] **Step 5: Run everything:** `npm run verify`, then `npm run test:e2e` — Expected: both green.

- [ ] **Step 6: Commit** `feat(category-limit): endpoints for limits of groups (HAN-195)`
