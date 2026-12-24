# HAN-67 Transaction Fingerprint Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Recognize a bank transaction that already came with a confirmed statement, and keep one transaction from ever becoming two bills.

**Architecture:** A pure function turns the rows of a statement into fingerprints. A service in a new `bank-import` module marks the rows of an import that a confirmed import already holds. Partial unique indexes on the rows that became a bill are the last line of defence.

**Tech Stack:** NestJS, MikroORM 7 (legacy decorators), PostgreSQL 16, Jest.

**Spec:** `docs/superpowers/specs/2026-12-24-han-67-transaction-fingerprint-design.md`

## Global Constraints

- Key: bank, `account_mask`, `operation_date`, `booking_date`, `amount`, `currency`, ordinal among identical rows. Never the description, merchant, balance or original amount.
- Originals come only from `confirmed` imports of the same household, and never have status `already_imported`.
- The unique indexes cover only `created` and `linked`.
- No parser, endpoint, controller, bill creation or change to `household-copy*.ts`.
- Migrations follow README «Migrations»: timeouts first; a new foreign key `not valid`, validated in the next migration; `concurrently` in a non-transactional migration, each index dropped `if exists` first. Never edit an older migration.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, knip, jscpd, Squawk or tsconfig settings or baselines.
- Never run `migration:fresh` or point a command at the dev database `accounting`. Other sessions use the default test databases, so prefix every e2e/int run with `E2E_DB_NAME=accounting_han67_e2e E2E_REDIS_DB=14`.
- Work only in `.worktrees/han-67`. End every commit message with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. **Rows already loaded by the caller:** the service writes with SQL, so stale entities would still say `new` and HAN-81 would create a bill. They must show the new status. Pinned by `refreshes rows the caller has loaded` (Task 3).
2. **Rows persisted but not flushed** must be searched too. Pinned by `sees rows that are not flushed yet` (Task 3).
3. **Called on a confirmed import by mistake:** its own `created` rows must not turn into duplicates. Pinned by `leaves rows that already have an outcome` (Task 3).
4. **An amount the database prints differently** (`5` and `5.00`) must give one fingerprint, a malformed one an error. Pinned in Task 1.
5. **Both a restored and a deleted original exist:** the link must point at the one that is a bill. Pinned by `prefers the original that became a bill` (Task 3).

---

### Task 1: Fingerprint function

**Files:**
- Create: `src/modules/bank-import/transaction-fingerprint.ts`
- Test: `src/modules/bank-import/transaction-fingerprint.spec.ts`

**Interfaces:**
- Consumes: `BankCode`, `Currency` from `src/types`.
- Produces:

```ts
export interface FingerprintRow {
  account_mask?: string | null;
  operation_date: string; // YYYY-MM-DD
  booking_date?: string | null;
  amount: string; // signed decimal, at most 2 places
  currency: Currency;
}
/** One fingerprint per row, in the order of the statement. */
export function fingerprintRows(bank: BankCode, rows: FingerprintRow[]): string[];
```

- [ ] **Step 1: Write the failing spec**

Rows are typed in from the maib fixtures (card mask `'0000'`, account mask `'0001'`, currency MDL). `row(overrides)` defaults to operation `2026-10-04`, booking `2026-10-05`, amount `-92.55`, mask `0000` (`NEA ODOS AE`).

| Test | Assertion |
|---|---|
| `never changes for a stored row` | two default rows → exactly `b5c5a1adb719b979ad1063854ec6b4d7be0e889502e954acc30459fc6170fac7`, `6d6e3173ff845bdec7fb257ce3e8248c66cd11d18910b274db543ddeb1c7d37d` |
| `tells identical rows apart` | the two transfers (`0001`, `2026-09-27` both dates, `2000.00`) differ |
| `recognizes rows of a fuller statement` | 2 identical rows, then 3 → the first two equal, the third is new |
| `numbers each group on its own` | a row's fingerprint is the same with and without other rows (`-47.80`, booking `2026-10-06`) before it |
| `does not mix booking dates` | `-42.72` booked `2026-10-05` keeps its fingerprint when a `-42.72` booked `2026-10-06` is printed before it |
| `it.each` over each key field | changing mask, operation date, booking date, amount, sign or currency changes the fingerprint |
| `reads an amount by value` | `-5`, `-5.0`, `-5.00` give one fingerprint; `-0.05` differs from `-0.50` |
| `accepts missing fields` | `null` and absent mask / booking date give the same fingerprint |
| `refuses a malformed amount` | `'1 216.86'`, `'5.001'`, `'NaN'`, `''` throw |

There is one `BankCode`, so the bank in the key is covered by the pinned value only.

- [ ] **Step 2: Run it**

Run: `npm test -- src/modules/bank-import`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

The hashed text is fixed by the pinned value: `JSON.stringify([1, bank, account_mask ?? null, operation_date, booking_date ?? null, cents, currency, ordinal])`, where `1` is the key version and `cents` a string such as `'-9255'` built from the digits, without floats. Ordinals start at 0 per group of rows equal in every other element. Above the version constant, a comment: changing the key orphans stored fingerprints, so they must be recomputed with it.

- [ ] **Step 4: Run it again.** Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/modules/bank-import
git commit -m "feat(bank-import): transaction fingerprint (HAN-67)"
```

---

### Task 2: Link to the original and unique indexes

**Files:**
- Modify: `src/entities/bank-transaction.entity.ts`, `src/types/bank-transaction-status.enum.ts`
- Create: `src/migrations/Migration20261224150000_AddBankTransactionDuplicateOf.ts`, `Migration20261224150001_ValidateBankTransactionDuplicateOfFk.ts`, `Migration20261224150002_AddBankTransactionUniqueIndexes.ts`
- Modify: `src/migrations/.snapshot-accounting.json` (generated, never by hand)
- Test: `test/bank-import-schema.int-spec.ts`

**Interfaces:**
- Produces: `BankTransaction.duplicate_of?: Rel<BankTransaction> | null` (column `duplicate_of_id`).

- [ ] **Step 1: Add the failing tests** to the existing int-spec, with its helpers

- `it.each` over `created`/`linked` pairs and both keys: a second spent row in another import of the household fails with `23505` and the index name. The `bank_tx_id` case uses different fingerprints.
- `a key binds only rows that became a bill`: next to a `created` row, rows `new`, `already_imported`, `skipped`, `skipped_by_user` with the same fingerprint are accepted; so is a `created` row in `otherId`.
- `different bank ids may share a fingerprint`: two `created` rows with `bank_tx_id` `A` and `B`.
- `a deleted expense can be restored`: original → `skipped_by_user`, then its duplicate → `created`.
- `deleting the original keeps its duplicate`: `duplicate_of_id` becomes null, the row stays.
- `migrates the duplicate link down and up`: run the three new migrations' queries down in reverse order, then up, stripping ` concurrently` since the test is in a transaction. After down, the column and three indexes are gone; after up, all are back. Reuse one `run` helper with the existing down/up test.

- [ ] **Step 2: Run it**

Run: `E2E_DB_NAME=accounting_han67_e2e E2E_REDIS_DB=14 npm run test:e2e -- test/bank-import-schema.int-spec.ts`
Expected: FAIL, column `duplicate_of_id` does not exist.

- [ ] **Step 3: Change the entity**

`duplicate_of`: `@ManyToOne(() => BankTransaction)`, nullable, `fieldName: 'duplicate_of_id'`, delete `set null`, update `no action`, key `bank_transactions_duplicate_of_id_fkey`. Indexes, as `expression`:

```sql
create unique index "bank_transactions_household_fingerprint_unique" on "bank_transactions" ("household_id", "fingerprint") where "bank_tx_id" is null and "status" in ('created', 'linked')
create unique index "bank_transactions_household_bank_tx_id_unique" on "bank_transactions" ("household_id", "bank_tx_id") where "bank_tx_id" is not null and "status" in ('created', 'linked')
create index "bank_transactions_duplicate_of_id_index" on "bank_transactions" ("duplicate_of_id") where "duplicate_of_id" is not null
```

In the enum, document `LINKED`: set only when the import is confirmed; a candidate found for the preview is not a link, or the unique index would act before the user decides.

- [ ] **Step 4: Write the migrations**

First: column and key `not valid`. Second: `validate constraint`. Third, non-transactional: the three indexes. Templates: `Migration20261211140000…140002`. Generate the snapshot with `migration:create` on the scratch database, then replace the generated file with these three.

- [ ] **Step 5: Check on a scratch database**

```bash
docker exec accounting_postgres createdb -U postgres accounting_han67
DB_NAME=accounting_han67 npm run migration:up
DB_NAME=accounting_han67 npm run migration:check
DB_NAME=accounting_han67 npm run migration:drift
MIGRATIONS_BASE=origin/dev npm run migrations:lint
docker exec accounting_postgres dropdb -U postgres accounting_han67
```

Expected: all applied, no drift, Squawk clean. Drop only `accounting_han67`, which this step created.

- [ ] **Step 6: Run the int-spec again** (command of Step 2). Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/entities src/types src/migrations test/bank-import-schema.int-spec.ts
git commit -m "feat(bank-import): one bank transaction, one bill (HAN-67)"
```

---

### Task 3: Search for duplicates

**Files:**
- Create: `src/modules/bank-import/bank-transaction-dedup.service.ts`, `src/modules/bank-import/bank-import.module.ts`
- Modify: `src/app.module.ts` (add `BankImportModule` after `BillModule`), `README.md` (a short «Bank import» entry next to the other entities)
- Test: `src/modules/bank-import/bank-transaction-dedup.int-spec.ts`

**Interfaces:**
- Consumes: `fingerprintRows` (Task 1, in the test), `BankTransaction.duplicate_of` (Task 2).
- Produces, for HAN-78 and HAN-81:

```ts
@Injectable()
export class BankTransactionDedupService {
  /** Runs in tx's transaction; returns how many rows it marked. */
  markAlreadyImported(tx: EntityManager, importId: string): Promise<number>;
}
```

- [ ] **Step 1: Write the failing int-spec**

Each test runs in a transaction that is rolled back, as in `test/bank-import-schema.int-spec.ts`. A local `statement(rows, { status, householdId })` inserts an import and its rows with fingerprints from `fingerprintRows`.

- `marks the overlap of two statements`: confirmed A, B, C (`created`) and pending B, C, D → returns 2; B and C are `already_imported` and linked to their originals, D is `new`.
- `keeps two identical purchases of a day`: 2 in the confirmed statement, 3 in the next → returns 2, the third stays `new`; within one statement returns 0.
- `it.each(['processing', 'pending', 'cancelled', 'failed'])`: an original in such an import is ignored (`failed` needs an `error_code`).
- `ignores another household`.
- `it.each(['created', 'linked', 'skipped', 'skipped_by_user'])`: such an original counts; `already_imported` does not.
- `marks a skipped row`: a `skipped` row (income) of the new statement is marked too.
- `compares bank ids when both rows have one`: same id with another fingerprint → marked; different ids with one fingerprint → not; an id on one side only → by fingerprint. All three in one statement.
- `prefers the original that became a bill`: a `skipped_by_user` original in a newer import and a `created` one in an older → linked to the `created` one.
- `marks nothing twice`: the second call returns 0 and the links stay.
- `leaves rows that already have an outcome`: on a confirmed import with `created`, `linked` and `skipped_by_user` rows and an identical confirmed `skipped_by_user` original → returns 0.
- `refreshes rows the caller has loaded` and `sees rows that are not flushed yet`: through entities in `tx`.
- `finds what was confirmed meanwhile`: two pending statements share a row, a call for the second returns 0, the first is confirmed with the row `created`, the next call returns 1.

- [ ] **Step 2: Run it**

Run: `E2E_DB_NAME=accounting_han67_e2e E2E_REDIS_DB=14 npm run test:e2e -- src/modules/bank-import`
Expected: FAIL, service not found.

- [ ] **Step 3: Implement**

`tx.flush()`, then one `update … returning` through `tx.getConnection().execute(…, tx.getTransactionContext())`, then `tx.find` of the returned ids with `refresh: true`. The query:

- marks only rows with status `new` or `skipped`;
- joins candidates as a `union all` of two equalities, by `bank_tx_id` and by `fingerprint` where either side has no `bank_tx_id`. One `or` condition would compare every pair of rows;
- requires the same `household_id` and the same `bank` of the import;
- picks one original per row with `distinct on`: `created` / `linked` first, then the latest `confirmed_at`, then `id`.

- [ ] **Step 4: Run it again.** Expected: PASS.

- [ ] **Step 5: Run the whole gate**

Run at the same time: `npm run verify` and `E2E_DB_NAME=accounting_han67_e2e E2E_REDIS_DB=14 npm run test:e2e`.
Expected: both green; `git status` shows only this task's files. Then drop `accounting_han67_e2e`.

- [ ] **Step 6: Commit**

```bash
git add src/modules/bank-import src/app.module.ts README.md
git commit -m "feat(bank-import): mark transactions that were already imported (HAN-67)"
```
