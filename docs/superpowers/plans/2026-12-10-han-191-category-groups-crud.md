# HAN-191 Category Groups CRUD Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `GET/POST/PUT/DELETE /households/:hid/category-groups` over the HAN-190 schema.

**Architecture:** New Nest module `src/modules/category-group/` shaped like `category` (controller → service → MikroORM `EntityManager`, barrel `index.ts`). A reusable name validator goes to `src/common/validators`, a trim transform to `src/common/transforms`. Tests are e2e (`test/*.e2e-spec.ts`, supertest + `createTestApp`/`registerUser` from `test/utils/app.ts`).

**Tech Stack:** NestJS, MikroORM (Postgres), class-validator/class-transformer, Jest + supertest.

**Spec:** `docs/superpowers/specs/2026-12-10-han-191-category-groups-crud-design.md`

## Global Constraints

- Branch `feat/han-191-category-groups-crud` (stacked on `feat/han-190-category-groups-schema`). Commits end with `(HAN-191)` and the `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` line.
- Route prefix `households/:hid/category-groups`, guards `JwtAuthGuard, HouseholdMemberGuard`, `@ApiTags('category-groups')`, `@ApiBearerAuth('JWT-auth')`.
- Name: trimmed, length 1–40, no line breaks / control / invisible chars → 400. Duplicate (case-insensitive, live groups of the household) → 409 via the global filter (no own catch).
- `sort_order`: integer, `>= 0`, `<= Number.MAX_SAFE_INTEGER`.
- `template_key` is read-only through the API.
- Other modules import only from `src/modules/category-group/index.ts`; the Nest module is not exported there (same header comment as `category/index.ts`).
- `npm run verify` (type-check, lint, arch, dup, knip, unit) must stay green; knip forbids unused exports.

## Review Focus

1. Name of spaces only (`"   "`) → trims to empty → 400, not a stored blank group.
2. `"  Food "` and `"food"` → second is 409 (trim happens before the unique index sees it).
3. `PUT` renaming a group to its own name in another case (`Food` → `FOOD`) → 200 (the index row is its own).
4. A soft-deleted category whose `group_id` still points to a live group → not listed anywhere.
5. `PUT` with an empty body → 200, nothing changes.

---

### Task 1: Name validator and trim transform

**Files:**
- Create: `src/common/validators/is-safe-name.ts`, `src/common/validators/is-safe-name.spec.ts`
- Create: `src/common/transforms/trim-string.ts`, `src/common/transforms/trim-string.spec.ts`

**Interfaces:**
- Produces: `IsSafeName(validationOptions?: ValidationOptions): PropertyDecorator` — constraint name `isSafeName`, message `"$property must not contain line breaks, control or invisible characters"`; rejects non-strings and any match of `/[\p{Cc}\p{Cf}  ]/u`. Length is NOT checked here (DTOs use `MinLength`/`MaxLength`).
- Produces: `TrimString(): PropertyDecorator` — `Transform` that trims strings, passes non-strings through (pattern of `normalize-email.ts`).

- [ ] **Step 1: Write failing unit tests** (style of `max-bytes.spec.ts`, `Probe` class):
  - `IsSafeName` accepts `'Groceries'`, `'Meat & Fish'`, `'Продукты'`, `'Îngrijire ș ț'`;
  - rejects `'a\nb'`, `'a\rb'`, `'a\tb'`, `'a​b'`, `'a‮b'`, `'a b'`, `12` — each with `constraints` key `isSafeName`;
  - `TrimString`: `plainToInstance(Probe, { value: '  Food  ' }).value === 'Food'`; `{ value: 5 }` stays `5`.
- [ ] **Step 2:** `npx jest src/common/validators/is-safe-name src/common/transforms/trim-string` → FAIL (modules missing).
- [ ] **Step 3:** Implement both files per Interfaces.
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** Commit `feat(validators): safe-name validator and trim transform (HAN-191)`.

> knip: these exports become used in Task 2; commit Tasks 1–2 before running `npm run knip`, or run `verify` only at the end of Task 2.

### Task 2: Module, `POST` and `GET`

**Files:**
- Create: `src/modules/category-group/{category-group.module.ts,category-group.controller.ts,category-group.service.ts,index.ts}`
- Create: `src/modules/category-group/dto/{create-category-group.dto.ts,category-group-response.dto.ts}`
- Create: `src/modules/category-group/decorators/api-responses.decorator.ts`
- Modify: `src/app.module.ts` (import `CategoryGroupModule` after `CategoryModule`)
- Test: `test/category-groups.e2e-spec.ts`

**Interfaces:**
- Consumes: `IsSafeName`, `TrimString` (Task 1); `CategoryGroup`, `Category.group` (HAN-190 entities).
- Produces (DTOs, `category-group-response.dto.ts`, all with `@ApiProperty`):
  - `CategoryRefDto { id: string; name: string }`
  - `CategoryGroupDto { id; name; sort_order: number; template_key: string | null; created_at: Date; updated_at: Date }`
  - `CategoryGroupWithCategoriesDto extends CategoryGroupDto { categories: CategoryRefDto[] }`
  - `CategoryGroupListDto { groups: CategoryGroupWithCategoriesDto[]; ungrouped: CategoryRefDto[] }`
- Produces (`create-category-group.dto.ts`): `CreateCategoryGroupDto { name: string (@TrimString @IsString @MinLength(1) @MaxLength(40) @IsSafeName); sort_order?: number (@IsOptional @IsInt @Min(0) @Max(Number.MAX_SAFE_INTEGER)) }`
- Produces (service `CategoryGroupService`):
  - `create(householdId: string, dto: CreateCategoryGroupDto): Promise<CategoryGroupDto>`
  - `list(householdId: string): Promise<CategoryGroupListDto>`
  - private `toDto(group: CategoryGroup): CategoryGroupDto` (reused by Task 3)
- `index.ts` exports the response DTO classes (types the e2e test imports).

- [ ] **Step 1: Write failing e2e tests** in `test/category-groups.e2e-spec.ts` (setup as `name-uniqueness.e2e-spec.ts`; user from `registerUser(app, 'groups')`; helpers `postGroup(body)`, `list(): Promise<CategoryGroupListDto>`):
  - `POST {name:'Groceries'}` → 201, body has `id`, `name:'Groceries'`, `sort_order:0`, `template_key:null`;
  - second `POST {name:'Home'}` → `sort_order:1`; `POST {name:'First', sort_order:0}` keeps `0`;
  - `GET` → `groups` names in order `['First','Groceries','Home']` (tie on 0 broken by name), each `categories: []`; `ungrouped` equals all live categories of the household as `{id,name}` sorted by name;
  - a category whose `group_id` is set (via `em`/SQL: `app.get(EntityManager).getConnection().execute('update categories set group_id = ? where id = ?', …)`) appears under its group, not in `ungrouped`; a soft-deleted category with that `group_id` appears nowhere (Review Focus 4);
  - 409: `POST {name:'groceries'}`, and `POST {name:'  Groceries '}` (Review Focus 2);
  - 400: names `''`, `'   '` (Review Focus 1), 41×`'a'`, `'a\nb'`, `'a​b'`; `sort_order: -1`, `1.5`; unknown field `template_key:'x'` → 400 (global `forbidNonWhitelisted` in `app.setup.ts`).
- [ ] **Step 2:** `npm run test:e2e -- category-groups` → FAIL (404 route).
- [ ] **Step 3:** Implement DTOs, service, controller (`@Post()` 201, `@Get()`), Swagger decorators (pattern of `category/decorators/api-responses.decorator.ts`: 201/200, 400, 401, 403, 409), module (`MikroOrmModule.forFeature([CategoryGroup, Category, Household, HouseholdMember])` — `HouseholdMember` is needed by the guard as in `CategoryModule`), wire into `app.module.ts`.
  - `create`: `sort_order ?? (max(sort_order) of live groups + 1, or 0)`; one `em.persist(...).flush()`.
  - `list`: two queries — live groups of the household ordered `sort_order asc, name asc`; live categories of the household ordered by `name` with `group` populated (or `group_id` raw). A category goes to its group if that group is in the live list, else to `ungrouped`.
- [ ] **Step 4:** `npm run test:e2e -- category-groups` → PASS; `npm run verify` → PASS.
- [ ] **Step 5:** Commit `feat(category-group): create and list category groups (HAN-191)`.

### Task 3: `PUT :id` and `DELETE :id`

**Files:**
- Create: `src/modules/category-group/dto/update-category-group.dto.ts`
- Modify: `category-group.service.ts`, `category-group.controller.ts`, `decorators/api-responses.decorator.ts`
- Test: `test/category-groups.e2e-spec.ts`

**Interfaces:**
- Produces: `UpdateCategoryGroupDto { name?: string; sort_order?: number }` — same decorators as create, both `@IsOptional`.
- Produces: `update(id: string, householdId: string, dto: UpdateCategoryGroupDto): Promise<CategoryGroupDto>`; `remove(id: string, householdId: string, now: Date = new Date()): Promise<void>`.
- Not found (other household, deleted, unknown) → `NotFoundException(\`Category group with ID ${id} not found\`)`.

- [ ] **Step 1: Write failing e2e tests:**
  - `PUT {name:'Food'}` → 200, `name:'Food'`, `sort_order` unchanged; `PUT {sort_order:5}` → 200, name unchanged, `GET` order reflects it;
  - `PUT {name:'FOOD'}` on the same group → 200 (Review Focus 3); `PUT {name:'home'}` when `Home` exists → 409;
  - `PUT {}` → 200, `name` and `sort_order` unchanged (Review Focus 5);
  - `PUT`/`DELETE` of a random UUID → 404; of a deleted group → 404; `PUT {name:'a\nb'}` → 400;
  - `DELETE` → 204; the group is gone from `GET`; its categories are in `ungrouped`; SQL `select group_id from categories where id = ?` → `null`;
  - after delete, `POST` with the same name → 201.
- [ ] **Step 2:** `npm run test:e2e -- category-groups` → new tests FAIL.
- [ ] **Step 3:** Implement. `update`: `findOne({ id, household: { id: householdId }, deleted_at: null })`, assign defined fields, flush. `remove`: `em.fork().transactional(tx => …)` — find the group as above with `LockMode.PESSIMISTIC_WRITE`, `tx.nativeUpdate(Category, { group: id }, { group: null })`, set `deleted_at = now`. Controller: `@Put(':id')` 200, `@Delete(':id')` 204, `ParseUUIDPipe`, `@ApiParam` as in `CategoryController`.
- [ ] **Step 4:** `npm run test:e2e -- category-groups` → PASS.
- [ ] **Step 5:** Commit `feat(category-group): rename, reorder and delete category groups (HAN-191)`.

### Task 4: Household isolation

**Files:**
- Modify: `test/household-isolation.e2e-spec.ts`

**Interfaces:**
- Consumes: `POST /households/:hid/category-groups` (Task 2) to create one group per user in `createResources`.

- [ ] **Step 1:** Add a `group` id to the resources record (created in `createResources`). `crud()` includes `GET :id`, which groups do not have, so add the four existing routes explicitly to `scopedRoutes`: `post`/`get` `${h}/category-groups`, `put`/`delete` `${h}/category-groups/${r.group}`. Add a separate `it` under "another household's record ids": alice `PUT {name:'x'}` and `DELETE` `${own()}/category-groups/${bobs.group}` → 404, and alice's `GET` list does not contain bob's group id. Extend `expectBobsDataIntact`: bob's `GET` list still holds his group with its original name.
- [ ] **Step 2:** `npm run test:e2e -- household-isolation` → PASS (guard and service already enforce it).
- [ ] **Step 3:** `npm run verify` and `npm run test:e2e` → PASS.
- [ ] **Step 4:** Commit `test(category-group): household isolation of category groups (HAN-191)`.
