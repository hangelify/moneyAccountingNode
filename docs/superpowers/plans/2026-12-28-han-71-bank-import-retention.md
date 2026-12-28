# HAN-71 Bank Import Retention Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task (one implementer, test-driven). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The nightly retention job cancels bank imports nobody confirmed in 7 days and clears personal data of confirmed ones after 30.

**Architecture:** Two new jobs in `RetentionService`, on its cron, advisory lock and batches. The clearing rule moves from the budget copy into one function of the `bank-import` module that both use. No migration, no new endpoint.

**Tech Stack:** NestJS 11, MikroORM 7, PostgreSQL 16, Jest.

**Spec:** `docs/superpowers/specs/2026-12-28-han-71-bank-import-retention-design.md`

## Global Constraints

- Variables: `UNCONFIRMED_BANK_IMPORT_RETENTION_DAYS` (7), `BANK_TRANSACTION_RAW_RETENTION_DAYS` (30); whole days >= 1, anything else stops startup.
- Cancelled: `pending` and `processing` with `created_at < now - 7 days`. Cleared: rows of `confirmed` imports with `confirmed_at < now - 30 days`. `failed` imports are untouched.
- Cleared means `raw_description` and `balance_after` null, `raw_merchant` `''` unless `type = 'expense'`. No other column changes.
- Neither job filters by household: soft-deleted budgets are cleaned too.
- Logs carry counts only.
- No migration, no change to the entities or to the shape of any response.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, arch, jscpd, knip or tsconfig settings or baselines. Another module is imported only through its `index.ts`.
- Node 24 (`nvm use 24`), then `npm ci`: the worktree has no `node_modules`. Run e2e with a database of its own: `E2E_DB_NAME=accounting_han71_e2e E2E_REDIS_DB=14 npm run test:e2e -- <pattern>`.
- Commits carry the configured git identity and no mention of Claude or AI, no `Co-Authored-By`. Do not push.

## Review Focus

1. **A statement is still being saved when the job runs:** the import is skipped whole, never cancelled with rows left. Pinned in Task 2.
2. **The user confirms while the job runs:** the confirmed import keeps its rows. Pinned in Task 2.
3. **The same statement is uploaded after the clearing:** its rows are `already_imported`. Pinned in Task 3.
4. **The job runs every night over the same rows:** cleared rows are not rewritten. Pinned in Task 3.
5. **The budget is soft-deleted:** both jobs still clean it. Pinned in Tasks 2 and 3.

---

### Task 1: One rule for clearing bank text

A refactoring: the HAN-277 tests already pin the behaviour.

**Files:**
- Create: `src/modules/bank-import/cleared-bank-text.ts`
- Modify: `src/modules/bank-import/index.ts`, `src/modules/household/household-copy.ts` (`TABLE_COPIES.bank_transactions`)
- Test: `src/modules/household/household-copy.int-spec.ts` (unchanged)

**Interfaces:**
- Produces, exported from `src/modules/bank-import/index.ts`:

```ts
/**
 * SQL values that clear the personal data of a statement row: the bank's
 * text of anything but spending may name a person. `row` is the alias of
 * bank_transactions in the query.
 */
export function clearedBankText(row: string): {
  raw_merchant: string; // case when <row>.type = 'expense' then <row>.raw_merchant else '' end
  raw_description: string; // null
  balance_after: string; // null
}
```

- [ ] **Step 1: Run the copy tests before the change**

Run: `E2E_DB_NAME=accounting_han71_e2e E2E_REDIS_DB=14 npm run test:e2e -- household-copy`
Expected: PASS.

- [ ] **Step 2: Add the function and use it.** In `household-copy.ts` replace the three entries `raw_merchant`, `raw_description`, `balance_after` of the `bank_transactions` remap with `...clearedBankText('s')`, imported from `'../bank-import'`.

- [ ] **Step 3: Run them again, and the architecture check**

Run: the command of step 1, then `npm run type-check && npm run arch`
Expected: PASS; no import cycle (the barrel holds no controller).

- [ ] **Step 4: Commit** `refactor(bank-import): one rule for clearing bank text (HAN-71)`

---

### Task 2: Cancel abandoned imports

**Files:**
- Modify: `src/modules/retention/retention.env.ts`, `src/modules/retention/retention.service.ts`, `src/modules/bank-import/index.ts`, `README.md`, `.env.example`
- Test: `src/modules/retention/retention.env.spec.ts`, `src/modules/retention/retention.service.int-spec.ts` (config literal only), `src/modules/retention/bank-import-retention.int-spec.ts` (new)

**Interfaces:**
- Produces: `RetentionConfig.unconfirmedImportDays: number`; `RetentionService.cancelAbandonedImports(now = new Date()): Promise<number>`, the number of imports cancelled.
- Produces: `BankImportService` exported from `src/modules/bank-import/index.ts`, with the comment «Public for the retention test that compares its cancel with the nightly one», as `HouseholdService` is in its barrel.

- [ ] **Step 1: Write the failing env test.** In `retention.env.spec.ts` add `UNCONFIRMED_BANK_IMPORT_RETENTION_DAYS` to `VARS`; the defaults contain `unconfirmedImportDays: 7`, and `'10'` is read as `10`. The existing `describe.each` then covers `0`, `-1`, `1.5`, `abc`.

- [ ] **Step 2: Write the failing int-spec.** `bank-import-retention.int-spec.ts` uses `MikroORM.init(createMikroOrmConfig())` from `@mikro-orm/postgresql`, raw inserts and committed data removed in `afterAll`, as `bank-import.int-spec.ts` does. Build the service as `new RetentionService(orm.em, config, 2)`, dates relative to the real clock. Every import gets rows with `raw_merchant: 'P2P de IVAN POPESCU'`. Under `describe('cancelAbandonedImports')`:

| Test | Assertion |
|---|---|
| `cancels an old %s import and deletes its rows` (`pending`, `processing`; 8 days) | `status` = `cancelled`, 0 rows |
| `leaves a fresh %s import` (`pending`, `processing`; 6 days) | status unchanged, rows kept |
| `leaves an old %s import` (`failed`, `confirmed`; 60 days) | status unchanged, rows kept |
| `cleans a deleted budget` (household with `deleted_at`) | `cancelled`, 0 rows |
| `ends like BankImportService.cancel` | two equal old imports, one through each: `to_jsonb(i) - 'id' - 'file_sha256'` equal, 0 rows both |
| `lets the same file in again` | `BankImportService.create` with the same household and hash resolves with a new id |
| `works through more imports than one batch` | 3 old imports, all cancelled; result >= 3 |

- [ ] **Step 3: Write the failing concurrency tests** in the same block. Another transaction changes an old import and stays open while the job runs; the job must return without waiting:

| Test | Open transaction | While open | After commit |
|---|---|---|---|
| `skips an import whose statement is being saved` | `finishParsing(tx, id)` on `processing`, then inserts a row | job resolves | `pending` with its row; the next run leaves `cancelled`, 0 rows |
| `skips an import that is being confirmed` | `update bank_imports set status = 'confirmed', confirmed_at = now()` | job resolves | `confirmed`, rows kept, also after the next run |

- [ ] **Step 4: Run them**

Run: `npm test -- retention.env` and `E2E_DB_NAME=accounting_han71_e2e E2E_REDIS_DB=14 npm run test:e2e -- retention`
Expected: FAIL, `unconfirmedImportDays` and `cancelAbandonedImports` do not exist.

- [ ] **Step 5: Implement.** Change the private `inBatches` to take the work of one batch, `(name: string, batch: (tx: EntityManager) => Promise<number>)`, with the present single-statement jobs going through a small helper; their behaviour stays. The new job uses the lock name `bank-imports` and two statements in the batch's transaction, the second with `uuids()` from `src/common/utils/uuid-array.ts`:

```sql
with batch as (
  select id from bank_imports
   where status in ('processing', 'pending') and created_at < ?
   limit ?
   for update skip locked
)
update bank_imports set status = 'cancelled'
 where id in (select id from batch)
returning id;

delete from bank_transactions where import_id = any(?::uuid[]);
```

Comment why they are two: a single statement would miss rows saved between its snapshot and the lock. The batch's result is the number of returned ids. Call the job in `runScheduled` through `report` as `abandoned bank import(s)`, and add the new field to the config literal of `retention.service.int-spec.ts`.

- [ ] **Step 6: Document.** A row in the README table «Data Retention» and an entry in `.env.example` after `AI_AUDIT_RAW_RETENTION_DAYS`:

| Data | Rule |
|---|---|
| `bank_imports` not confirmed (`processing`, `pending`) | cancelled N days after the upload and their `bank_transactions` deleted; the same file can be uploaded again |

- [ ] **Step 7: Run the commands of step 4 again.** Expected: PASS, the old retention tests included.

- [ ] **Step 8: Commit** `feat(retention): cancel bank imports nobody confirmed (HAN-71)`

---

### Task 3: Clear personal data of confirmed imports

**Files:**
- Modify: `src/modules/retention/retention.env.ts`, `src/modules/retention/retention.service.ts`, `src/modules/bank-import/dto/bank-import-response.dto.ts`, `src/entities/bank-transaction.entity.ts` (comments only), `README.md`, `.env.example`
- Test: `src/modules/retention/retention.env.spec.ts`, `src/modules/retention/retention.service.int-spec.ts` (config literal only), `src/modules/retention/bank-import-retention.int-spec.ts`

**Interfaces:**
- Consumes: `clearedBankText(row)` (Task 1), the new `inBatches` (Task 2), `BankTransactionDedupService.markAlreadyImported(tx, importId)` from `../bank-import`.
- Produces: `RetentionConfig.bankTextDays: number`; `RetentionService.scrubBankText(now = new Date()): Promise<number>`, the number of rows cleared.

- [ ] **Step 1: Write the failing env test:** `BANK_TRANSACTION_RAW_RETENTION_DAYS` in `VARS`, default `bankTextDays: 30`, `'45'` read as `45`.

- [ ] **Step 2: Write the failing int tests** under `describe('scrubBankText')`. Rows start with `raw_description: 'IBAN MD00'`, `balance_after: '99.00'`:

| Test | Assertion |
|---|---|
| `clears a %s row` (every `BankTransactionType`; confirmed 31 days ago) | `raw_description` and `balance_after` null; `raw_merchant` kept for `expense`, `''` for the other four; `to_jsonb(t)` without the three columns is unchanged |
| `leaves a statement confirmed 29 days ago` | the whole row unchanged, though uploaded 60 days ago |
| `cleans a deleted budget` | cleared as above |
| `does not rewrite cleared rows` | `xmin::text` of an expense and a transfer row is the same after a second run, which returns 0 |
| `clears a row that has only a merchant` | a transfer with null description and balance, as the maib parser saves it, ends with `''` |
| `still recognizes a cleared transaction` | the original is a cleared `created` expense; a new `pending` import has a row with the same date and fingerprint; `markAlreadyImported` returns 1, the row is `already_imported` with `duplicate_of_id` = the original |
| `works through more rows than one batch` | 3 rows in one import, all cleared |
| `skips a row another transaction holds` | with the row under `for update` the job resolves and leaves it; the next run clears it |

- [ ] **Step 3: Write the failing log test** `logs counts only`: spy on `Logger.prototype.log` and `error`, seed one abandoned import and one old confirmed one, call `runScheduled()`. Both are cleaned, `log` was called for both jobs, `error` was not, and no argument contains `POPESCU` or `IBAN`. Restore the spies.

- [ ] **Step 4: Run them** (commands of Task 2, step 4). Expected: FAIL, `bankTextDays` and `scrubBankText` do not exist.

- [ ] **Step 5: Implement.** Lock name `bank-text`, one statement, built from `const cleared = clearedBankText('t')`. The `is distinct from` condition is what keeps cleared rows out of later runs:

```sql
with batch as (
  select t.id from bank_transactions t
    join bank_imports i on i.id = t.import_id
   where i.status = 'confirmed' and i.confirmed_at < ?
     and (t.raw_merchant, t.raw_description, t.balance_after) is distinct from
         (${cleared.raw_merchant}, ${cleared.raw_description}, ${cleared.balance_after})
   limit ?
   for no key update of t skip locked
)
update bank_transactions t
   set raw_merchant = ${cleared.raw_merchant},
       raw_description = ${cleared.raw_description},
       balance_after = ${cleared.balance_after}
 where t.id in (select id from batch)
```

Call it in `runScheduled` as `bank transaction text(s)`. Extend the comment of the class with both jobs, and the config literal of `retention.service.int-spec.ts`.

- [ ] **Step 6: Document.**
  - README table, variable `BANK_TRANSACTION_RAW_RETENTION_DAYS`, default 30: `raw_description` and `balance_after` of `bank_transactions` set to `NULL`, and `raw_merchant` emptied for anything but spending, N days after the import is confirmed. Below the table, under «Kept indefinitely»: the transactions themselves, with dates, amounts, bill links and fingerprints.
  - `.env.example`: the same variable.
  - Swagger, descriptions only: `raw_merchant` «As the bank printed it; empty for anything but an expense some time after the import is confirmed (30 days by default)»; `raw_description` «As the bank printed it; may name a person, so it becomes null some time after the import is confirmed (30 days by default)».
  - Entity comments of `raw_merchant`, `raw_description` and `balance_after`: say that `RetentionService` clears them.

- [ ] **Step 7: Run the tests again** (commands of Task 2, step 4). Expected: PASS.

- [ ] **Step 8: Run every check**

Run: `npm run verify`, then `E2E_DB_NAME=accounting_han71_e2e E2E_REDIS_DB=14 npm run test:e2e`
Expected: both exit 0. `git diff --stat origin/dev -- src/migrations` prints nothing; `migration:drift` runs in CI, as no column changed.

- [ ] **Step 9: Commit** `feat(retention): clear personal data of confirmed statements (HAN-71)`
