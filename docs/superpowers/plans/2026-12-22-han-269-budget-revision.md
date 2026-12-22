# HAN-269 Budget Revision Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `households.revision` counter that grows on every write to shared budget data, maintained by Postgres triggers. It is served by `GET /households/:hid/revision` and in `GET /households/:hid`.

**Architecture:** One migration adds the column, a `bump_household_revision(uuid)` function and row-level **deferred constraint triggers** on the budget tables. The triggers fire at commit, and a transaction-local flag makes each household grow **by exactly one per transaction**. The household module reads the column and exposes it.

**Tech Stack:** NestJS 12, MikroORM 7 (PostgreSQL 16), Jest (unit, `*.int-spec.ts` against the test DB, `*.e2e-spec.ts` with supertest).

**Spec:** `docs/superpowers/specs/2026-12-22-han-269-budget-revision-design.md`

## Change against the spec (decided while planning, to confirm with the owner)

The spec says statement-level triggers. With those, the `households` row lock would be taken mid-transaction. Many writes take `FOR UPDATE` row locks afterwards (bill, limit and duplicate services), so two writers in one household could deadlock: A holds households and waits for bill Y, while B holds bill Y and waits for households. Deferred triggers take the households lock only at commit, after every other lock. The dedupe flag keeps the spec's goal (one step per operation, not N) and makes it stronger (one step per transaction). Task 1 updates the spec's «Триггеры» and «Риски» sections to match.

## Global Constraints

- Column: `households.revision bigint not null default 0`; in the entity, `revision: number` (BigIntType in `'number'` mode).
- Tables that bump: `bills`, `bill_sub_categories` (via `bill_id → bills.household_id`), `categories`, `sub_categories` (via `category_id → categories.household_id`), `category_groups`, `category_limits`, `category_limit_carry_stops`, `markets`, `bill_duplicate_dismissals`, `household_members`, `households` (own columns).
- Tables that do not bump: `household_invites`, `bill_batches`, `bill_batch_items`, and every table with no household.
- An UPDATE that moves a row to another household bumps both.
- Reads never change the revision; a rolled-back transaction does not change it.
- Every migration starts with `set local lock_timeout = '5s';` and `set local statement_timeout = '60s';`, passes Squawk (`MIGRATIONS_BASE=origin/dev npm run migrations:lint`), and never adds itself to `PRE_SQUAWK_MIGRATIONS`.
- API: `GET /households/:hid/revision` → `200 { "revision": <number> }`, guarded by `JwtAuthGuard` + `HouseholdMemberGuard` (non-member or deleted household → 403). Clients compare the value only for equality.
- Commits: `feat(household): … (HAN-269)`, ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Many writes in one transaction** (bulk category create, a bill saved with 30 lines, household copy on shared delete) must give exactly +1, not +N. Covered in Task 1 (`one transaction gives one step`).
2. **Writes through native SQL** (`nativeUpdate` in draft cleanup, raw `execute`) must bump like ORM writes. Covered in Task 1: every test writes with raw SQL.
3. **Cascade delete of a bill with lines** must bump once and not fail when the line trigger finds its bill already gone at commit. Covered in Task 1 (`cascade delete`).
4. **A transaction that rolls back** must leave the revision unchanged, or the client would refetch for nothing. Covered in Task 1 (`rollback`).
5. **The ORM must never write `revision`** back from a stale entity: renaming a household after a child write must not reset the counter. Covered in Task 2 (`rename keeps growing`).

---

### Task 1: Revision column and triggers

**Files:**
- Modify: `src/entities/household.entity.ts`
- Create: `src/migrations/Migration20261222130000_AddHouseholdRevision.ts`
- Modify: `src/migrations/.snapshot-accounting.json` (regenerated, not by hand)
- Create: `test/budget-revision.int-spec.ts`
- Modify: `docs/superpowers/specs/2026-12-22-han-269-budget-revision-design.md` (sections «Триггеры», «Риски»)

**Interfaces:**
- Produces: `Household.revision: number`; SQL function `bump_household_revision(hid uuid) returns void`. Task 2 reads only the column.

- [ ] **Step 1: Write the failing int-spec `test/budget-revision.int-spec.ts`**

Set it up like `test/household-concurrency.int-spec.ts` (`MikroORM.init(createMikroOrmConfig())`, a `sql()` helper, `jest.setTimeout(30_000)`). Seed two households A and B with raw SQL (a user, `households`, `household_members`), plus in A a category group, a category, a sub-category, a market and a confirmed bill with one line. Add the helper `revision(hid): Promise<number>` (`select revision::int …`). Each test measures the delta around the action:

- `it.each` over the direct tables (`categories`, `category_groups`, `category_limits`, `category_limit_carry_stops`, `markets`, `bills`, `bill_duplicate_dismissals`, `household_members`): for INSERT, UPDATE and DELETE of a row in A, `revision(A)` grows by 1 and `revision(B)` by 0.
- `sub_categories` and `bill_sub_categories`: insert, update and delete each bump the parent's household by 1.
- `moves a bill to another household`: `update bills set household_id = B` → A +1, B +1.
- `one transaction gives one step`: inside `em.transactional`, insert 3 categories, update the group and insert a bill line → A +1.
- `separate transactions give separate steps`: two autocommit inserts → A +2.
- `cascade delete`: delete the bill that has lines → A +1, no error.
- `rollback`: inside a transaction that throws after an insert → A +0.
- `rename`: `update households set name = 'X' where id = A` → +1; a rename and a category insert in one transaction → +1 (the bump's own update of `households` does not fire the trigger again).
- `ignored tables`: insert into `household_invites` and `bill_batches` → A +0.
- `reads`: `select * from categories where household_id = A` → +0.

- [ ] **Step 2: Run it and see it fail**

Run: `npm run test:e2e -- test/budget-revision.int-spec.ts`
Expected: FAIL, `column "revision" does not exist`.

- [ ] **Step 3: Add the entity property**

In `Household`: `revision!: number` with `@Property({ type: new BigIntType('number'), nullable: false, default: 0 })`. Use whatever MikroORM 7 needs so the snapshot records `default '0'`. The application never assigns it.

- [ ] **Step 4: Generate the migration and snapshot**

With the dev DB up and migrated, run `npx mikro-orm migration:create --name AddHouseholdRevision`. Rename the file and class to `Migration20261222130000_AddHouseholdRevision`. Keep the generated `add column` SQL and add the timeouts. Then append to `up()`:

```sql
create function bump_household_revision(hid uuid) returns void
language plpgsql as $$
declare
  flag text := 'budget_revision.h' || replace(hid::text, '-', '');
begin
  -- One step per household per transaction: the flag is transaction-local.
  if hid is null or current_setting(flag, true) = '1' then return; end if;
  perform set_config(flag, '1', true);
  update households set revision = revision + 1 where id = hid;
end $$;
```

Add three row trigger functions (`returns trigger`, `return null`):
- `touch_household_revision()` bumps `OLD.household_id` on UPDATE/DELETE and `NEW.household_id` on INSERT/UPDATE.
- `touch_household_revision_via_bill()` does the same with `(select household_id from bills where id = …bill_id)` for OLD and NEW. A missing bill yields null and is skipped.
- `touch_household_revision_via_category()` does the same via `categories`.
- `households` uses `touch_household_revision_self()`, which bumps `NEW.id`.

For each table in Global Constraints, create the trigger:
`create constraint trigger <table>_budget_revision after insert or update or delete on <table> deferrable initially deferred for each row execute function <fn>();`
On `households` it is `after update` only, with `when (old.revision = new.revision)`, so the bump's own update does not fire it again.

`down()` drops the triggers, then the functions, then the column, each with `if exists`.

- [ ] **Step 5: Run the int-spec and see it pass**

Run: `npm run test:e2e -- test/budget-revision.int-spec.ts`
Expected: PASS, all cases.

- [ ] **Step 6: Run the migration checks**

Run: `MIGRATIONS_BASE=origin/dev npm run migrations:lint && npm run migration:drift && npm run migration:check`
Expected: all pass. If Squawk flags a statement, rewrite it the way Squawk suggests. A `squawk-ignore` is allowed only with a one-line reason, as in `AddBillLinePosition`.

- [ ] **Step 7: Bring the spec in line**

In the spec's «Триггеры» section, replace statement-level triggers with deferred row triggers that use the per-transaction flag. Under «Риски», state that the households lock is taken only at commit (no deadlock with `FOR UPDATE` on child rows) and that a transaction touching two households may still rarely deadlock with another doing the same in reverse order. Postgres aborts one of them and the client retries.

- [ ] **Step 8: Commit**

```bash
git add -- src/entities/household.entity.ts src/migrations/Migration20261222130000_AddHouseholdRevision.ts src/migrations/.snapshot-accounting.json test/budget-revision.int-spec.ts docs/superpowers/specs/2026-12-22-han-269-budget-revision-design.md
git commit -m "feat(household): budget revision kept by Postgres triggers (HAN-269)"
```

---

### Task 2: Serve the revision

**Files:**
- Modify: `src/modules/household/dto/household-response.dto.ts`
- Modify: `src/modules/household/household.service.ts`
- Modify: `src/modules/household/household.controller.ts`
- Modify: `src/modules/household/household.service.spec.ts` (mocks gain `revision`)
- Create: `test/budget-revision.e2e-spec.ts`

**Interfaces:**
- Consumes: `Household.revision: number` (Task 1).
- Produces: `class HouseholdRevisionDto { revision: number }`; `HouseholdDetailResponseDto.revision: number`; `HouseholdService.getRevision(hid: string): Promise<HouseholdRevisionDto>`; route `GET /households/:hid/revision`. HAN-270 (the front) relies on exactly this shape.

- [ ] **Step 1: Write the failing e2e `test/budget-revision.e2e-spec.ts`**

Use `createTestApp` and `registerUser` from `test/utils/app.ts`. The owner invites Jane and she accepts, as in `household-invites.e2e-spec.ts` (`POST /households/:hid/invites`, then `POST /households/invites/accept` → 204). Tests:
- `does not change on reads`: Jane `GET /households/:hid/revision` twice → 200, same `revision`, a number.
- `grows when the owner sets a group limit`: the owner creates a group (`POST …/category-groups`, `{ name: 'Groceries' }`) and posts a limit (`POST …/category-limits/groups/:groupId`, `{ period_type: 'MONTHLY', amount: 400 }` → 201). Jane's revision is now `>` the value before.
- `is in the household details`: `GET /households/:hid` `.revision` equals `GET …/revision` `.revision`.
- `rename keeps growing`: owner writes a category, then `PUT /households/:hid` with a new name. The revision is greater than after the category write.
- `refuses outsiders`: a third user → 403.

- [ ] **Step 2: Run it and see it fail**

Run: `npm run test:e2e -- test/budget-revision.e2e-spec.ts`
Expected: FAIL, 404 on `/revision`.

- [ ] **Step 3: Implement**

- DTO: `HouseholdRevisionDto` with `@ApiProperty({ example: 42, description: 'Grows on every change of the budget data; compare for equality only.' })`. Add the same property to `HouseholdDetailResponseDto`.
- Service: `getRevision(hid)` reads only `revision` of the live household (`deleted_at: null`) and throws `NotFoundException` if it is missing. `getHousehold` adds `revision: household.revision` to its result.
- Controller: `@Get(':hid/revision')` with `@UseGuards(HouseholdMemberGuard)`, `@ApiOperation({ summary: "The household's budget revision" })`, `@ApiOkResponse({ type: HouseholdRevisionDto })`, `@ApiParam({ name: 'hid' })`, and `ParseUUIDPipe` like its neighbours.

- [ ] **Step 4: Run the e2e and unit tests and see them pass**

Run: `npm run test:e2e -- test/budget-revision.e2e-spec.ts && npm test -- src/modules/household`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -- src/modules/household test/budget-revision.e2e-spec.ts
git commit -m "feat(household): GET /households/:hid/revision (HAN-269)"
```

---

### Task 3: Whole-branch verification

- [ ] **Step 1:** Run `npm run verify`. Expected: type-check, lint, arch, dup, knip and unit tests all pass.
- [ ] **Step 2:** Run `npm run test:e2e`. Expected: the whole e2e/int suite passes, including `household-copy.int-spec.ts` (copy inserts into many budget tables in one transaction) and `household-shared-delete*.int-spec.ts`.
- [ ] **Step 3:** Open `/api` (Swagger) on `npm run start:dev`. Expected: `GET /households/{hid}/revision` is listed with the `HouseholdRevisionDto` schema, and the household detail schema has `revision`.
