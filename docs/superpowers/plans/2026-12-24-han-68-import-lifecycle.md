# HAN-68 Bank Import Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A statement file cannot be imported twice, an unfinished import can be found and cancelled, and a deleted bank expense does not come back by itself.

**Architecture:** `BankImportService` in the existing `bank-import` module owns the states of an import; each transition locks the import's row. A partial unique index refuses a repeated file. `BillCrudService.softDeleteBill` updates the statement rows of the bill in its own transaction.

**Tech Stack:** NestJS, MikroORM 7 (legacy decorators), PostgreSQL 16, Jest.

**Spec:** `docs/superpowers/specs/2026-12-24-han-68-import-lifecycle-design.md`

## Global Constraints

- Transitions: `processing` → `pending` | `failed` | `cancelled`; `pending` → `cancelled`. Nothing here sets `confirmed` (HAN-81).
- No upload, parsing, bill creation, cron, throttler or change to `household-copy*.ts`.
- 409 bodies: `{ statusCode: 409, message, reason: 'file_already_imported', import_id, status }` and `{ statusCode: 409, message, reason: 'not_cancellable', status }`.
- The bill module never imports `bank-import`: HAN-81 needs the opposite direction.
- Never return or log `file_sha256`, `fingerprint`, `bank_tx_id` or `balance_after`.
- Migrations follow README «Migrations». Never edit an older migration, nor the snapshot by hand.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, knip, jscpd, Squawk or tsconfig settings or baselines.
- Never run `migration:fresh` or point a command at the dev database `accounting`. Prefix every e2e/int run with `E2E_DB_NAME=accounting_han68_e2e E2E_REDIS_DB=13`.
- Work only in `.worktrees/han-68`. Before Task 1 run `npm ci` there. End every commit message with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. **Cancel races the end of parsing:** whichever comes first, the import ends `cancelled` with no rows. Pinned by `cancel and finish at once` (Task 1).
2. **An import of another household the caller also belongs to:** 404 for reading and cancelling, and nothing changes. Pinned in Task 2.
3. **An import with no rows yet** (`processing`, `failed`) stays in the list with `total: 0` and every count 0. Pinned in Task 2.
4. **The uploader's account is gone:** `created_by` is null, the list still works. Pinned in Task 2.
5. **Two statement rows attached to one bill:** deleting it updates both, and no other row. Pinned in Task 3.

---

### Task 1: States and the repeated file

**Files:**
- Modify: `src/entities/bank-import.entity.ts`, `src/modules/bank-import/bank-import.module.ts`
- Create: `src/migrations/Migration20261224160000_AddBankImportFileUnique.ts`, `src/modules/bank-import/bank-import.service.ts`
- Modify: `src/migrations/.snapshot-accounting.json` (generated)
- Test: `src/modules/bank-import/bank-import.int-spec.ts`; modify `test/bank-import-schema.int-spec.ts`, `src/modules/bank-import/bank-transaction-dedup.int-spec.ts`

**Interfaces:**
- Produces, for Task 2, HAN-78 and HAN-81:

```ts
export const BANK_IMPORTS_FILE_UNIQUE = 'bank_imports_household_file_unique'; // entity file

@Injectable()
export class BankImportService {
  /** A processing import, in its own transaction; 409 for a repeated file. */
  create(args: {
    householdId: string; userId: string;
    bank: BankCode; format: BankStatementFormat; fileSha256: string;
  }): Promise<{ id: string }>;
  /** Call in the transaction that saves the rows, before saving them.
   *  False: no longer processing, so drop the result. */
  finishParsing(tx: EntityManager, importId: string): Promise<boolean>;
  /** False when the import is no longer processing. Own transaction. */
  markFailed(importId: string, code: BankImportErrorCode): Promise<boolean>;
  cancel(householdId: string, importId: string): Promise<void>;
}
```

- [ ] **Step 1: Let the existing tests hold several imports.** Both specs insert every import with one hash, which the new index refuses. In the `addImport` helper and the `statement` helper, default `file_sha256` to a fresh hash per call: `createHash('sha256').update(randomUUID()).digest('hex')`. Assertions stay as they are.

- [ ] **Step 2: Write the failing tests**

In `test/bank-import-schema.int-spec.ts`:
- `it.each(['processing', 'pending', 'confirmed'])`: a second import of the same file in the household fails with `23505` and `bank_imports_household_file_unique` (`confirmed` needs `confirmed_at`).
- `it.each(['cancelled', 'failed'])`: next to such an import the file is accepted (`failed` needs `error_code`); in `otherId` it always is.
- `migrates the file index down and up`, with the existing `run` helper.

In `bank-import.int-spec.ts`, on committed data (the service opens its own transactions); `afterAll` deletes the users and households it created:

| Test | Assertion |
|---|---|
| `creates a processing import` | status, bank, format, hash and `created_by` are saved |
| `refuses a repeated file` | `ConflictException` whose response equals the 409 body above, with the first import's id and `status: 'processing'` |
| `accepts the file again after a cancel / a failure` | a new id each time |
| `accepts the file in another household` | a new id |
| `two uploads at once make one import` | `Promise.allSettled` of two `create`: one fulfilled, one 409 with the winner's id |
| `finishes parsing` | `true`, `pending`; a second call → `false` |
| `marks a failure with its code` | `true`, `failed`, `parse_failed` |
| `it.each` finish / fail on `cancelled` and `confirmed` | `false`, the import unchanged |
| `it.each(['processing', 'pending'])` cancel | `cancelled`, its rows deleted, another import's rows kept |
| `cancels twice` | the second call resolves |
| `it.each(['confirmed', 'failed'])` cancel | 409 `not_cancellable` with that status, rows kept |
| `cancel of an unknown import or another household's` | `NotFoundException`, import unchanged |
| `cancel and finish at once` | in both orders, with the first transaction held open until the second waits on its lock: the import is `cancelled` and has no rows; `finishParsing` returns `false` when the cancel was first |

- [ ] **Step 3: Run them**

Run: `E2E_DB_NAME=accounting_han68_e2e E2E_REDIS_DB=13 npm run test:e2e -- bank-import`
Expected: FAIL, `bank-import.service` not found and the index missing.

- [ ] **Step 4: Add the index**

On the entity, as `expression`, and in the migration with `concurrently if not exists`:

```sql
create unique index "bank_imports_household_file_unique" on "bank_imports" ("household_id", "file_sha256") where "status" not in ('cancelled', 'failed')
```

Template: `Migration20261224150002` (non-transactional, timeouts, `drop … if exists` first). Generate the snapshot with `migration:create` on the scratch database, then replace the generated file with this one.

- [ ] **Step 5: Implement the service**

- `create`: insert on a fork. On `UniqueConstraintViolationException` with this constraint (pattern: `manual-bill-batch.service.ts`), look on a fresh fork for the household's import of that hash that is neither cancelled nor failed. Found → 409. Not found → insert once more; a second refusal without a holder rethrows.
- The other methods load the import with `LockMode.PESSIMISTIC_WRITE`, then check its status. `cancel` deletes the rows in the same transaction.

- [ ] **Step 6: Check the migration on a scratch database**

```bash
docker exec accounting_postgres createdb -U postgres accounting_han68
DB_NAME=accounting_han68 npm run migration:up
DB_NAME=accounting_han68 npm run migration:check
DB_NAME=accounting_han68 npm run migration:drift
MIGRATIONS_BASE=origin/dev npm run migrations:lint
docker exec accounting_postgres dropdb -U postgres accounting_han68
```

Expected: all applied, no drift, Squawk clean. Drop only `accounting_han68`, which this step created.

- [ ] **Step 7: Run the tests again** (command of Step 3). Expected: PASS, the HAN-67 specs included.

- [ ] **Step 8: Commit**

```bash
git add src/entities src/migrations src/modules/bank-import test/bank-import-schema.int-spec.ts
git commit -m "feat(bank-import): import states, one import per file (HAN-68)"
```

---

### Task 2: List, read and cancel endpoints

**Files:**
- Create: `src/modules/bank-import/bank-import.controller.ts`, `src/modules/bank-import/dto/bank-import-response.dto.ts`, `src/modules/bank-import/decorators/api-responses.decorator.ts`, `src/modules/bank-import/index.ts`
- Modify: `src/modules/bank-import/bank-import.service.ts`, `src/modules/bank-import/bank-import.module.ts` (entities the guard needs, as in `category-group.module.ts`), `README.md` («Bank import» entry: states, the 409, the three endpoints)
- Test: `test/bank-imports.e2e-spec.ts`

**Interfaces:**
- Consumes: `BankImportService.cancel` (Task 1).
- Produces: `list(householdId): Promise<BankImportDto[]>`, `get(householdId, importId): Promise<BankImportDetailDto>`. `index.ts` exports the DTO types and `BankTransactionDedupService` (used by Task 3's test).

```ts
class BankImportDto {
  id: string; bank: BankCode; format: BankStatementFormat; status: BankImportStatus;
  error_code: BankImportErrorCode | null;
  created_by: { id: string; first_name: string } | null;
  created_at: string; confirmed_at: string | null; // ISO
  total: number;
  counts: Record<BankTransactionStatus, number>; // every status, zeros included
}
class BankImportTransactionDto {
  id: string; row_index: number; account_mask: string | null;
  operation_date: string; booking_date: string | null; // YYYY-MM-DD
  amount: string; currency: Currency;
  original_amount: string | null; original_currency: Currency | null; fee: string | null;
  raw_merchant: string; raw_description: string | null;
  type: BankTransactionType; status: BankTransactionStatus;
  bill_id: string | null; duplicate_of_id: string | null;
}
class BankImportDetailDto extends BankImportDto { transactions: BankImportTransactionDto[] }
```

Amounts are decimal strings, as the entity holds them.

- [ ] **Step 1: Write the failing e2e spec.** Imports and rows are inserted with SQL, as there is no upload yet. Base URL `/households/:hid/bank-imports`.

- `lists imports newest first, without cancelled ones`: `processing`, `pending`, `confirmed`, `failed` (with `error_code`) and `cancelled` → four ids in order.
- `counts rows by status`: rows `new` ×2, `skipped`, `already_imported` → `total: 4` and the whole `counts` object with `toEqual`; an import without rows has `total: 0` and all zeros.
- `shows who uploaded it`: id and first name; null when `created_by_user_id` is null.
- `reads an import with its rows`: rows inserted out of order come by `row_index`; one row checked whole with `toEqual`, so no extra field leaks.
- `reads a cancelled import`: 200, `transactions: []`.
- `cancels a pending import`: 204, twice; it leaves the list. Another member of the household can cancel it too.
- `refuses to cancel a confirmed import`: 409, body with `toEqual`.
- `hides an import of another household`: the user is a member of both; GET and DELETE through the wrong household → 404, status unchanged.
- 401 without a token, 403 for a non-member, 400 for a malformed id, on each route.

- [ ] **Step 2: Run it**

Run: `E2E_DB_NAME=accounting_han68_e2e E2E_REDIS_DB=13 npm run test:e2e -- test/bank-imports.e2e-spec.ts`
Expected: FAIL with 404 on every route.

- [ ] **Step 3: Implement.** Controller and Swagger follow `category-group`: guards `JwtAuthGuard, HouseholdMemberGuard`, `ParseUUIDPipe`, 204 on DELETE. Order: `created_at desc, id`. Counts for the whole list come from one query grouped by import and status. Both 409 reasons are described in Swagger where they can occur; `file_already_imported` is described in README only, until HAN-78 adds the upload.

- [ ] **Step 4: Run it again.** Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/modules/bank-import test/bank-imports.e2e-spec.ts README.md
git commit -m "feat(bank-import): list, read and cancel imports (HAN-68)"
```

---

### Task 3: Deleting a bill of a statement

**Files:**
- Modify: `src/modules/bill/bill-crud.service.ts` (`softDeleteBill`)
- Test: `test/bank-bill-delete.e2e-spec.ts`

**Interfaces:**
- Consumes: `BankTransactionDedupService.markAlreadyImported(tx, importId)` from `src/modules/bank-import` (test only).

- [ ] **Step 1: Write the failing e2e spec.** Bills and confirmed imports are inserted with SQL, the bill is deleted through `DELETE /households/:hid/bills/:id`.

- `it.each(['created', 'linked'])`: the row becomes `skipped_by_user` with `bill_id` null.
- `updates every row of the bill and no other`: two `linked` rows of one bill, a `created` row of another bill.
- `finds the row of a moved bill`: the import is in household A, the bill in B, both the user's.
- `a bill from no statement`: 204, no row changes.
- `the next statement does not bring it back`: after the delete, a pending import with the same fingerprint → `markAlreadyImported` returns 1 and the row is `already_imported`.
- `a bank bill promoted from duplicate stays counted`: a bank bill (row `created`) is a `duplicate` of a photo bill; deleting the photo bill makes it `confirmed`, and its row stays `created`.
- `a refused delete changes nothing`: DELETE through a household that does not hold the bill → 404, the row unchanged.

- [ ] **Step 2: Run it**

Run: `E2E_DB_NAME=accounting_han68_e2e E2E_REDIS_DB=13 npm run test:e2e -- test/bank-bill-delete.e2e-spec.ts`
Expected: FAIL, the row is still `created` / `linked`.

- [ ] **Step 3: Implement.** In `softDeleteBill`, after the bill is flushed, one `em.nativeUpdate(BankTransaction, …)` by `bill` and status `created` / `linked`. It is not limited to `householdId`; a comment says why (moved bills) and that a new way to delete a bill must do the same.

- [ ] **Step 4: Run it again.** Expected: PASS.

- [ ] **Step 5: Run the whole gate**

Run at the same time: `npm run verify` and `E2E_DB_NAME=accounting_han68_e2e E2E_REDIS_DB=13 npm run test:e2e`.
Expected: both green; `git status` shows only this task's files. Then drop `accounting_han68_e2e`.

- [ ] **Step 6: Commit**

```bash
git add src/modules/bill/bill-crud.service.ts test/bank-bill-delete.e2e-spec.ts
git commit -m "feat(bill): a deleted bank bill is skipped in its statement (HAN-68)"
```
