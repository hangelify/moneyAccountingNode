# HAN-66 Bank Import Entities Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tables `bank_imports` and `bank_transactions` with their MikroORM entities, one migration and an updated snapshot; no business logic.

**Architecture:** Two entities next to the existing ones in `src/entities`, six native enums in `src/types`. A transaction references its import by `(import_id, household_id)`, so the database keeps both in one household. The entity maps that key with two relations: `import` for code, `import_scope` for the schema only.

**Tech Stack:** MikroORM 7 (legacy decorators), PostgreSQL 16, Jest int-specs against the e2e database.

**Spec:** `docs/superpowers/specs/2026-12-24-han-66-bank-import-entities-design.md`

## Global Constraints

- Columns, types, nullability, enum values, defaults, indexes and checks: exactly the two tables in the spec's «Схема».
- No service, module, endpoint, unique index on `file_sha256` / `bank_tx_id` / `fingerprint`, or change to `household-copy*.ts`.
- No budget revision trigger on the new tables.
- One migration, starting `up()` and `down()` with `set local lock_timeout = '5s';` and `set local statement_timeout = '60s';`. No `concurrently` (new tables). Never edit an older migration.
- No `eslint-disable`, `@ts-ignore`, `as any`, and no change to lint, knip, jscpd, Squawk or tsconfig settings or baselines.
- Never run `migration:fresh`, and never point a command at the dev database `accounting`: use a scratch database (Step 5).
- Decimals come back from the driver as strings: type them `string`, as `ExchangeRate.rate` does. Dates are `date` with `runtimeType: 'string'`.
- Foreign keys use `updateRule: 'no action'` and names `<table>_<column>_fkey`.

## Review Focus

1. **Query by import** (`{ import: id }`, `{ import: entity }`): with a composite relation these throw or silently return nothing. Pinned by `finds rows by import`.
2. **A row in another household than its import** must be refused. Pinned by `refuses a transaction of another household`.
3. **Physically deleting a bill that a `created` row points at** must succeed and null the link. Pinned by `deleting a bill keeps the transaction`.
4. **A status changed without its companion column** (failed without a code, confirmed without a time, and the reverse) must be refused. Pinned by the checks table.
5. **Negative and foreign-currency amounts** must survive a round trip unchanged. Pinned by `saves and reads back a transaction`.

---

### Task 1: Entities, migration and snapshot

**Files:**
- Create: `src/types/bank-code.enum.ts` (`BankCode`), `bank-statement-format.enum.ts` (`BankStatementFormat`), `bank-import-status.enum.ts` (`BankImportStatus`), `bank-import-error.enum.ts` (`BankImportErrorCode`), `bank-transaction-type.enum.ts` (`BankTransactionType`), `bank-transaction-status.enum.ts` (`BankTransactionStatus`)
- Create: `src/entities/bank-import.entity.ts`, `src/entities/bank-transaction.entity.ts`
- Create: `src/migrations/Migration20261224120000_AddBankImports.ts`
- Modify: `src/migrations/.snapshot-accounting.json` (generated, never by hand)
- Test: `test/bank-import-schema.int-spec.ts`

**Interfaces:**
- Consumes: `Household`, `User`, `Bill`, `Currency` (native enum `currency_enum`, already in the database).
- Produces, for HAN-67, HAN-68 and later:
  - `BankImport`: `household`, `bank`, `format`, `file_sha256: string`, `status` (default `PROCESSING`), `error_code?: BankImportErrorCode | null`, `created_by?`, `created_at: Date`, `confirmed_at?: Date | null`, `transactions: Collection<BankTransaction>` (mapped by `import`, ordered by `row_index`).
  - `BankTransaction`: `import`, `household`, `row_index: number`, `account_mask?`, `operation_date: string`, `booking_date?`, `amount: string`, `currency`, `original_amount?`, `original_currency?`, `fee?`, `balance_after?`, `raw_merchant: string`, `raw_description?`, `bank_tx_id?`, `fingerprint: string`, `type`, `status` (default `NEW`), `bill?`. Every optional one is `| null`.
  - Enum members are the upper-case of their values (`CASH_WITHDRAWAL = 'cash_withdrawal'`).

- [ ] **Step 1: Write the failing int-spec**

Set it up like `test/group-limits-schema.int-spec.ts`: one ORM, a transaction per test that is rolled back, the `sql`, `failure`, `queriesOf` and `run` helpers. Seed a user, two households (`householdId`, `otherId`) and a bill. For entity tests use `orm.em.fork()` with `em.setTransactionContext(trx)`. Tests:

- `saves and reads back a transaction`: through the entities, amount `'-831.16'` MDL, original `'-40.70'` EUR, `operation_date '2026-06-05'`, `raw_merchant 'REWE Markt GmbH-Zw'`; after `em.clear()` the same values come back, status is `new`, the import's is `processing`.
- `finds rows by import`: two imports with one row each; `{ import: id }`, `{ import: entity }` and `{ import: { $in: [id] } }` each return exactly the first row; `populate: ['transactions']` loads one.
- `refuses a transaction of another household`: code `23503`, message contains `bank_transactions_import_household_fkey`.
- `it.each` over the checks, each with code `23514` and its constraint name:

| Constraint | Refused rows |
|---|---|
| `bank_imports_error_code_check` | `failed` without a code; `pending` with one |
| `bank_imports_confirmed_at_check` | `confirmed` without a time; `pending` with one |
| `bank_transactions_original_check` | only `original_amount`; only `original_currency` |
| `bank_transactions_amount_check` | `amount = 0` |
| `bank_transactions_fee_check` | `fee = -1` |
| `bank_transactions_row_index_check` | `row_index = -1` |

- `refuses two rows with one index in an import`: `23505`, `bank_transactions_import_row_unique`.
- `deleting an import deletes its rows`; `deleting a household deletes its imports and rows` (delete the seeded bill first: its key is not under test).
- `deleting a bill keeps the transaction`: status `created`, then `delete from bills` → row kept, `bill_id` null, status still `created`.
- `down and up again`: run `down` → `to_regclass` of both tables is null and `pg_type` has none of the six new enums, `currency_enum` stays; run `up` → a row can be inserted.

- [ ] **Step 2: Run it and see it fail**

Run: `npm run test:e2e -- test/bank-import-schema.int-spec.ts`
Expected: FAIL, the entity and migration modules cannot be found.

- [ ] **Step 3: Write the enums and entities**

Constraint names are the ones in Step 1, plus: unique `bank_imports_id_household_unique`; indexes `bank_imports_household_created_index` (`household_id`, `created_at desc`), `bank_imports_created_by_user_id_index`, `bank_transactions_household_date_index`, `bank_transactions_bill_id_index` (partial). Compare statuses in checks as text (`status::text = 'failed'`), like `bills`.

The pair of relations in `BankTransaction`, declared after `household`:

```ts
@ManyToOne(() => BankImport, {
  nullable: false,
  fieldName: 'import_id',
  createForeignKeyConstraint: false,
})
import!: Rel<BankImport>;

/**
 * Schema only, never read or written: the foreign key that keeps a
 * transaction in the household of its import. As the one relation it
 * breaks queries: `{ import: entity }` silently finds nothing.
 */
@ManyToOne(() => BankImport, {
  nullable: true,
  hidden: true,
  lazy: true,
  joinColumns: ['import_id', 'household_id'],
  referencedColumnNames: ['id', 'household_id'],
  ownColumns: [],
  columnTypes: ['uuid', 'uuid'],
  deleteRule: 'cascade',
  updateRule: 'no action',
  foreignKeyName: 'bank_transactions_import_household_fkey',
})
import_scope?: Rel<BankImport>;
```

- [ ] **Step 4: Generate the migration**

Run `npx mikro-orm migration:create --name AddBankImports` with `DB_NAME=accounting_han66` (see Step 5 for creating it). Rename file and class to `Migration20261224120000_AddBankImports`; the snapshot stays as generated. Add the timeouts, and create the constraints inline in `create table` as `Migration20261222201829_AddHouseholdRevision` does. `import_id` and `household_id` must be `not null`. `down()` drops `bank_transactions`, `bank_imports`, then the six enums.

If the generated SQL touches any other table, stop: that is drift, not this task.

- [ ] **Step 5: Check the schema on a scratch database**

```bash
docker exec accounting_postgres createdb -U postgres accounting_han66
DB_NAME=accounting_han66 npm run migration:up
DB_NAME=accounting_han66 npm run migration:check
DB_NAME=accounting_han66 npm run migration:drift
MIGRATIONS_BASE=origin/dev npm run migrations:lint
docker exec accounting_postgres dropdb -U postgres accounting_han66
```

Create the database and run `migration:up` once before Step 4. Expected: all applied, `Entities, snapshot and migrated database agree.`, Squawk clean.

- [ ] **Step 6: Run the int-spec**

Run: `npm run test:e2e -- test/bank-import-schema.int-spec.ts`
Expected: PASS.

- [ ] **Step 7: Run the whole gate**

Run: `npm run verify`, then `npm run test:e2e`.
Expected: both green; `git status` shows only this task's files.

- [ ] **Step 8: Commit**

```bash
git add src/types/bank-*.enum.ts src/entities/bank-*.entity.ts src/migrations test/bank-import-schema.int-spec.ts
git commit -m "feat(bank-import): bank_imports and bank_transactions entities (HAN-66)"
```

End the message with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.
