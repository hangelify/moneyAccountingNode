# HAN-159 Shared Budget Delete — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `DELETE /households/:hid` by the owner deletes a solo budget, transfers a budget with one other member, or gives each of 2+ members a full copy — always 200 with a result body.

**Architecture:** `HouseholdService.softDeleteHousehold` takes locks in a fixed order (owner advisory → pending invites → household `FOR NO KEY UPDATE` → member rows), then branches. Copying is raw SQL `INSERT … SELECT` through temp id-mapping tables in a new `household-copy.ts` that depends only on tables. `removeMember`/`createInvite` re-check rights inside their transaction so a transfer cannot be undone by a waiting request.

**Tech Stack:** NestJS 11, MikroORM 6 (PostgreSQL), Jest (unit / `*.int-spec.ts` / `*.e2e-spec.ts`), supertest.

**Spec:** `docs/superpowers/specs/2026-12-02-han-159-shared-budget-delete-design.md` — read it first; this plan does not repeat its rationale.

## Global Constraints

- Node 24. Branch `feat/han-159-shared-budget-delete`; commits `<type>(household): … (HAN-159)` ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Cross-module imports only through a module's `index.ts`; `household-copy.ts` imports no other module's services (`npm run arch`).
- Isolation stays READ COMMITTED. Household row lock is `FOR NO KEY UPDATE`, never `FOR UPDATE`.
- Raw SQL inside a transaction always passes `txEm.getTransactionContext()` (pattern: `acceptInvite`).
- Response: `200 { outcome: 'deleted' | 'transferred' | 'copied', transferred_to: string | null, copies: { user_id, household_id }[] }`; `copies` ordered by `user_id`.
- Errors: 403 not owner, 404 missing/deleted, 409 `last_household`. `household_has_members` is removed everywhere.
- Copied bills: `deleted_at is null`, every status. Not copied: deleted bills, `bill_batches`, `ai_requests` (copy keeps `ai_request_id`). Categories, sub-categories, markets copied including soft-deleted.
- Copy name: `coalesce(nullif(trim(display_name), ''), households.name)` (the API already rejects blank names; the `nullif` guards old rows); copy gets no default categories and no `display_name`.
- Done = `npm run verify` and `npm run test:e2e` green.

## Review Focus

1. A member already at `HOUSEHOLD_MAX_HOUSEHOLDS` (5) gets a copy — no `household_limit` refusal, count stays 5. → Task 4 test `copies for a member at the household limit`.
2. `display_name` blank/whitespace falls back to the main name. → Task 3 test `names the copy by the main name when display_name is blank`.
3. A source budget with no bills, limits or markets copies cleanly (empty inserts). → Task 3 test `copies an empty budget`.
4. A line whose sub-category is soft-deleted under a live category, and a line with `category_id` null, keep their links/nulls. → Task 3 fixture + assertions.
5. Expired-but-`pending` invites are revoked on transfer too. → Task 2 test `revokes expired pending invites on transfer`.

---

## File Map

- Create `src/modules/household/dto/delete-household-response.dto.ts` — response DTOs (Swagger-decorated).
- Create `src/modules/household/household-copy.ts` — `copyHouseholdForMember`, `COPIED_COLUMNS`.
- Modify `src/modules/household/household.service.ts` — `softDeleteHousehold` (locks, branches, transfer), `removeMember`, `createInvite`.
- Modify `src/modules/household/household.controller.ts:126-142` — 200, return DTO, Swagger.
- Modify `src/modules/household/index.ts` — export `DeleteHouseholdResponseDto` type.
- Modify `src/modules/household/household.service.spec.ts` — drop the two mocked `softDeleteHousehold` tests (covered by int/e2e); adapt `removeMember` mock.
- Modify `test/household-lifecycle.e2e-spec.ts:160-240` — 204→200 body; drop `household_has_members` test.
- Create `test/household-copy.int-spec.ts`, `test/household-shared-delete.e2e-spec.ts`, `test/household-shared-delete-concurrency.int-spec.ts`.
- Modify `docs/superpowers/specs/2026-11-16-han-22-household-create-delete-design.md` — note that HAN-159 lifted `household_has_members`.

---

### Task 1: Response contract, lock order, solo delete

**Files:** create DTO file; modify service `softDeleteHousehold`, controller, `index.ts`, `household.service.spec.ts`, `test/household-lifecycle.e2e-spec.ts`.

**Interfaces:**
- Produces:
  ```ts
  export type DeleteHouseholdOutcome = 'deleted' | 'transferred' | 'copied';
  export class HouseholdCopyDto { user_id!: string; household_id!: string; }
  export class DeleteHouseholdResponseDto {
    outcome!: DeleteHouseholdOutcome;
    transferred_to!: string | null;
    copies!: HouseholdCopyDto[];
  }
  // HouseholdService
  softDeleteHousehold(hid: string, ownerId: string): Promise<DeleteHouseholdResponseDto>
  ```
  Inside the transaction, a private helper `lockForDelete(txEm, hid): Promise<{ id: string; name: string; currency: Currency; members: { user_id: string; role: 'owner'|'member'; display_name: string | null }[] }>` performing, in order: `select id from household_invites where household_id = ? and status = 'pending' order by id for update`; `select id, name, currency from households where id = ? and deleted_at is null for no key update` (none → 404); `select user_id, role, display_name from household_members where household_id = ? order by user_id for update`. Called after `lockUserHouseholds(txEm, ownerId)`. Soft delete itself: `update households set deleted_at = now() where id = ?` (raw).

- [ ] **Step 1: Update e2e expectations** in `household-lifecycle.e2e-spec.ts`: `deletes a household` and `frees a slot…` expect `200` and body `{ outcome: 'deleted', transferred_to: null, copies: [] }`; delete the test `rejects deleting a household with other members` (Task 2 replaces it). Keep `last_household` and member-403 tests.
- [ ] **Step 2: Run** `npm run test:e2e -- household-lifecycle` → FAIL (204 ≠ 200).
- [ ] **Step 3: Implement** DTO file, controller `@HttpCode(HttpStatus.OK)` + `@ApiOkResponse({ type: DeleteHouseholdResponseDto })`, service with `lockForDelete`; branch: others = members without owner; `0` → soft delete, return `deleted`; `>0` → keep throwing the old 409 for now (Tasks 2/4 replace it). `last_household` check stays before branching. Export the type from `index.ts`. Remove the two `softDeleteHousehold` unit tests from `household.service.spec.ts`.
- [ ] **Step 4: Run** `npm run test:e2e -- household-lifecycle household-concurrency` and `npm test -- household` → PASS (concurrent-deletes int test still keeps one household).
- [ ] **Step 5: Commit** `feat(household): delete answers 200 with outcome, lock order for HAN-159 (HAN-159)`.

### Task 2: Transfer to the only other member

**Files:** modify `household.service.ts`; create `test/household-shared-delete.e2e-spec.ts` (helpers `join`, `del`, `listHouseholds` copied from lifecycle spec — or extract to `test/utils/households.ts` if `npm run dup` flags them).

**Interfaces:**
- Consumes: `lockForDelete` (Task 1).
- Produces: private `transferHousehold(txEm, hid: string, ownerId: string, newOwnerId: string): Promise<void>` — `update household_members set role = 'owner'` for new owner; `delete` owner's membership row; `update household_invites set status = 'revoked' where household_id = ? and status = 'pending'`.

- [ ] **Step 1: Write e2e tests** (describe `transfer`):
  - `transfers to the only other member`: owner (with a spare budget) + member M joined; a pending invite to a third email exists. `DELETE` → 200 `{ outcome: 'transferred', transferred_to: <M user id>, copies: [] }`. Then: `GET /households/:hid` as M → 200, `role: 'owner'`, `member_count: 1`; as owner → 403; M's bill created before delete still in `GET /households/:hid/bills`; accepting the pending invite → 410 `reason: 'revoked'`.
  - `revokes expired pending invites on transfer`: same, invite's `expires_at` set to the past via SQL; after delete its DB `status` is `'revoked'`.
  - `keeps last_household for the owner`: owner whose only budget is shared with one member → 409 `last_household`, membership unchanged.
  (User ids: read `select id from users where email = ?`.)
- [ ] **Step 2: Run** `npm run test:e2e -- household-shared-delete` → FAIL (409).
- [ ] **Step 3: Implement** branch `others.length === 1` → `transferHousehold`, return `{ outcome: 'transferred', transferred_to, copies: [] }`.
- [ ] **Step 4: Run** same command → PASS.
- [ ] **Step 5: Commit** `feat(household): hand a shared budget to its only other member (HAN-159)`.

### Task 3: Copy a budget for one member (`household-copy.ts`)

**Files:** create `src/modules/household/household-copy.ts`, `test/household-copy.int-spec.ts`.

**Interfaces:**
- Produces:
  ```ts
  export type CopiedTable = 'categories' | 'sub_categories' | 'markets' | 'bills'
    | 'bill_sub_categories' | 'bill_duplicate_dismissals' | 'category_limits'
    | 'category_limit_carry_stops';
  /** Every column of each copied table, as the copy SQL lists them. */
  export const COPIED_COLUMNS: Readonly<Record<CopiedTable, readonly string[]>>;
  /** Copies `source` into a new household owned by `member`; returns its id. */
  export async function copyHouseholdForMember(
    txEm: EntityManager,
    source: { id: string; name: string; currency: Currency },
    member: { user_id: string; display_name: string | null },
  ): Promise<string>;
  ```
- Algorithm (the part the signature does not fix):
  1. Insert `households` (`name` per Global Constraints, `currency`, `created_by = member`) `returning id`; insert `household_members` (`role 'owner'`).
  2. `create temp table if not exists map_<t> (old_id uuid primary key, new_id uuid not null) on commit drop` for categories, sub_categories, markets, bills; `truncate` them first (the function runs once per member in one transaction). Fill: `insert into map_x select id, gen_random_uuid() from <x> where …` — categories/markets by `household_id` (all), sub_categories via `category_id in (select old_id from map_categories)`, bills `household_id = ? and deleted_at is null`.
  3. Insert in order categories → sub_categories → markets → bills → bill_sub_categories → bill_duplicate_dismissals → category_limits → category_limit_carry_stops, each `insert into t (<COPIED_COLUMNS[t]>) select … from t join map_… ` with id/household_id/FKs replaced through maps. Joins: `inner` for the row's own id and for `duplicate_of_id` / limit & carry-stop `category_id`; `left` for nullable `market_id`, line `category_id`, `sub_category_id` (null stays null). Dismissals: both bills inner-joined, written as `least(a.new_id, b.new_id), greatest(a.new_id, b.new_id)`.
  Build column lists from `COPIED_COLUMNS` so the guard test and the SQL can't drift.

- [ ] **Step 1: Write int tests** (pattern: `test/household-concurrency.int-spec.ts` — own `MikroORM.init`, SQL fixture via `sql()`):
  - `COPIED_COLUMNS matches the schema`: for each table, sorted `information_schema.columns` names equal sorted `COPIED_COLUMNS[t]`; failure message says "update household-copy.ts".
  - Fixture `seedRichHousehold()` (one source H, owner A, member B with `display_name 'Mine'`): categories Food, Home, Old (deleted); sub-categories Fruit (Food), Gone (Food, deleted); markets Shop, Closed (deleted); ai_request with `image_s3_keys ['k/1.jpg']`; bills: C1 confirmed (lines: Food/Fruit 10, Food/Gone 5, null category 2; market Shop), C2 confirmed (Old, market Closed), D1 duplicate of C1, DR draft (`ai_request_id`, `image_sha256 'abc'`), F1 failed (`parse_error_code` set), X deleted confirmed; dismissal (C1, C2); limits on Food: closed version + open version; carry stop on Food.
  - `copies every row 1:1 with new ids`: in `orm.em.fork().transactional`, call `copyHouseholdForMember`; per-table counts in the copy: categories 3, sub_categories 2, markets 2, bills 5 (X absent), lines 4, dismissals 1, limits 2, carry stops 1; no copied row's id equals a source id; copy name `'Mine'`, B is sole `owner`.
  - `remaps links inside the copy`: D1′.`duplicate_of_id` = C1′; lines of C1′ point at Food′/Fruit′/Gone′ and one null; C2′.market = Closed′ (deleted_at kept); DR′ keeps `ai_request_id` and `image_sha256`; dismissal pair is (least, greatest) of C1′, C2′; limits keep `effective_from/to`, `amount`, `created_by_id`.
  - `names the copy by the main name when display_name is blank` (`'  '`).
  - `copies an empty budget` (no bills/markets/limits; one category) → succeeds, counts match.
  - `runs twice in one transaction` (two members) → two distinct copies, both complete.
- [ ] **Step 2: Run** `npm run test:e2e -- household-copy` → FAIL (module missing).
- [ ] **Step 3: Implement** `household-copy.ts` per Interfaces.
- [ ] **Step 4: Run** same → PASS; `npm run arch` → no new violations.
- [ ] **Step 5: Commit** `feat(household): copy a budget for a member in SQL (HAN-159)`.

### Task 4: Copies for 2+ members, end to end

**Files:** modify `household.service.ts`; extend `test/household-shared-delete.e2e-spec.ts`; create `test/household-shared-delete-concurrency.int-spec.ts`.

**Interfaces:**
- Consumes: `copyHouseholdForMember`, `lockForDelete`.
- Branch `others.length >= 2`: snapshot locks `select 1 from bills where household_id = ? and deleted_at is null order by id for share` and same on `categories` (all rows of the household); for each other member in `user_id` order → `copyHouseholdForMember`; soft delete source; return `{ outcome: 'copied', transferred_to: null, copies }`. Remove the temporary 409 from Task 1.

- [ ] **Step 1: Write e2e tests** (describe `copies`): owner O + members B (`PUT /households/:hid/me` display_name `'B budget'`), C (no display_name). Fixture via API: two categories, a sub-category, 3 confirmed bills (one with a new market) in current and previous month, a MONTHLY limit then changed (second version); via SQL: a duplicate of one bill, a dismissal, a draft with `ai_request_id`, a failed bill, a carry stop. Capture as O before delete: `GET /bills`, `GET /bills/dashboard/spending-breakdown`, `GET /category-limits/report?period_type=MONTHLY` for the current and the previous period (param names per `LimitReportQueryDto`), `GET /bills/drafts`.
  - `gives each member a copy`: 200 `outcome 'copied'`, `copies` = [B, C] sorted by user_id, `transferred_to null`. For B and C: the copy is in `GET /households` with name `'B budget'` / main name, `role 'owner'`, `member_count 1`; each captured response equals the copy's response after replacing ids (compare amounts, dates, statuses, category names, report numbers — write a `normalize()` that drops `id`/`*_id` fields). Source `GET /households/:hid` → 404 for O, B, C.
  - `keeps household counts`: B's `GET /households` length same before and after.
  - `copies for a member at the household limit`: C filled to 5 budgets (incl. shared) → delete still 200; C still has 5.
- [ ] **Step 2: Write int concurrency tests** (service built as in `household-concurrency.int-spec.ts`; helper `holdThen(sqlLock, sqlInsert, ms)` running in its own transaction: lock, `pg_sleep`, insert, commit):
  - `no deadlock with a bill edit that adds a market`: B-side tx locks a source bill `for update`, sleeps 300 ms, inserts a `markets` row for the source; delete (2 members) starts after 100 ms. Both fulfil; no error code `40P01`.
  - `no deadlock with a limit write`: same with `categories … for update` + insert into `category_limits` (closed version, distinct dates).
  - `delete races an invite accept`: source with B, C and a pending invite to D; run `acceptInvite(D)` and delete together. Either D is in `copies` (accept won) or accept rejects with 410 `household_deleted`; never both missing/both present inconsistently.
  - `rolls back every copy on failure`: the test creates a trigger `before insert on households` that raises when `new.created_by` = C's id (dropped in `finally`); C sorts after B (pick ids so). Delete rejects; source still live with all members; no household created by B or C.
- [ ] **Step 3: Run** `npm run test:e2e -- household-shared-delete` → FAIL.
- [ ] **Step 4: Implement** the branch.
- [ ] **Step 5: Run** same → PASS (run concurrency file 3× to check flakiness).
- [ ] **Step 6: Commit** `feat(household): copy a shared budget for every member on delete (HAN-159)`.

### Task 5: Transfer-safe `removeMember` and `createInvite`

**Files:** modify `household.service.ts` (`removeMember`, `createInvite`), `household.service.spec.ts`; extend `test/household-shared-delete-concurrency.int-spec.ts`.

**Interfaces:**
- `removeMember` keeps its signature. Inside the transaction, after `lockUserHouseholds(target)`: `select user_id, role from household_members where household_id = ? and user_id in (?, ?) order by user_id for update`; derive requester/target from these rows (requester missing → 403; non-owner removing other → 403; target missing → 404); then the existing last-owner / last-household logic. The pre-transaction `memberRepo.findOne` goes away.
- `createInvite`: after the household lock, `HouseholdMember` of `inviter.id` with `role 'owner'` in this household must exist, else 403 `ForbiddenException('Only the household owner can perform this action')`.

- [ ] **Step 1: Write int tests**:
  - `a leave racing a transfer never empties the budget` (5 iterations): O + only member M; `Promise.allSettled([softDeleteHousehold(hid, O), removeMember(hid, M, M)])` (M has a second budget so leaving is allowed). After each: if household live → it has ≥ 1 member and exactly one owner.
  - `the former owner cannot invite after a transfer`: after transfer, `service.createInvite(hid, O, …)` → `ForbiddenException`.
  - `transfer races an invite accept without deadlock`: O + M + pending invite to D; both settle; no `40P01`; D either joined (then the outcome was `copied`) or got 410.
- [ ] **Step 2: Run** → FAIL (first test empties the budget in some iteration; second creates an invite).
- [ ] **Step 3: Implement**; adapt the `removeMember` unit test mock to the new query (it must still assert `ConflictException` for the sole owner).
- [ ] **Step 4: Run** `npm test -- household` and `npm run test:e2e -- household` → PASS.
- [ ] **Step 5: Commit** `fix(household): re-check rights inside remove and invite after a transfer (HAN-159)`.

### Task 6: Swagger, docs, full verification

**Files:** controller (Swagger), HAN-22 spec.

- [ ] **Step 1:** Controller: `@ApiOperation` summary describing the three outcomes; `@ApiConflictResponse` only `last_household`; no `household_has_members` left: `grep -rn household_has_members src test` → empty.
- [ ] **Step 2:** HAN-22 spec: under the delete section add one line — "409 `household_has_members` снят в HAN-159 (передача или копии)".
- [ ] **Step 3: Run** `npm run verify` → exit 0; `npm run test:e2e` → all suites pass.
- [ ] **Step 4: Commit** `docs(household): swagger and HAN-22 note for shared delete (HAN-159)`.
