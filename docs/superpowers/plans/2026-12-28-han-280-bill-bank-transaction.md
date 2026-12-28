# HAN-280 Bill Bank Transaction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task (one implementer, test-driven). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every single-bill response carries `bank_transaction`: the statement data of the bill, or null.

**Architecture:** One reader function in the `bill` module runs one SQL query and hides what the household may not see inside that query. The four `BillCrudService` methods that answer with one bill call it next to `duplicateInfo`; `toDetailDto` stays as it is, so the drafts list does not get the field.

**Tech Stack:** NestJS 12, MikroORM 7, PostgreSQL 16, Jest.

**Spec:** `docs/superpowers/specs/2026-12-28-han-280-bill-bank-transaction-design.md`

## Global Constraints

- Source: the bill's own operations, else those of its live (`deleted_at is null`) duplicates with `source = 'bank'`; status `created` or `linked` only.
- Order: own first, then the statement of the requested household, then the earliest `operation_date`, then `row_index`, then `id`.
- `account_mask` is null when the operation's household is not the requested one. `raw_merchant` is null then too, and for every type but `expense`.
- `raw_description`, `balance_after`, `fingerprint` and `bank_tx_id` are never selected.
- Amounts are signed strings with two decimals, dates are `YYYY-MM-DD` strings.
- The field is absent (not null) in the drafts list and in every bills list.
- No migration, no entity change, no new endpoint. The `bill` module does not import `bank-import`.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, arch, jscpd, knip or tsconfig settings or baselines.
- The spec's «Открытые вопросы» are not for the implementer to decide: build the behaviour above.
- Commits carry the configured git identity and no mention of Claude or AI, no `Co-Authored-By`. Do not push.

## Test Environment

Node 24 (`nvm use 24`), then `npm ci`: the worktree has no `node_modules`. Port 5432 may belong to another project (`keyword_suggestion_postgres`): never stop, change or connect to it. Start an own server on a free port, 55480 here:

```bash
docker run -d --rm --name han280_postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55480:5432 postgres:16-alpine
```

Below, `E2E` stands for this prefix; Redis is the project's own, in a database of its own:

```bash
DB_HOST=127.0.0.1 DB_PORT=55480 DB_USER=postgres DB_PASSWORD=postgres E2E_DB_NAME=accounting_han280_e2e E2E_REDIS_DB=13 npm run test:e2e --
```

When finished: `docker stop han280_postgres`, and no other container.

## Review Focus

1. **A bill moved to another budget:** its members see dates and amounts, never the account or the bank's text. Pinned in Task 1.
2. **A transfer made into a bill by the user:** its text may name a person and stays hidden even in its own budget. Pinned in Task 1.
3. **A bill with several operations:** the same one on every read. Pinned in Task 1.
4. **A duplicate mark set or removed:** the very answer of that request already follows the new links. Pinned in Task 2.
5. **An edit of a bank bill:** the answer of `PUT` keeps the block, so the page does not lose it on save. Pinned in Task 2.

---

### Task 1: The reader

**Files:**
- Create: `src/modules/bill/dto/bill-bank-transaction.dto.ts`, `src/modules/bill/bill-bank-transaction.ts`
- Test: `src/modules/bill/bill-bank-transaction.int-spec.ts` (new)

**Interfaces:**
- Produces, in the DTO file:

```ts
export class BillBankTransactionDto {
  operation_date!: string;
  booking_date!: string | null;
  account_mask!: string | null;
  amount!: string;
  currency!: Currency;
  original_amount!: string | null;
  original_currency!: Currency | null;
  raw_merchant!: string | null;
}
```

- Produces, in `bill-bank-transaction.ts`, a plain function like `readCategoryRef` in `bill-slice-refs.ts`, so no test that builds `BillCrudService` by hand needs a new argument:

```ts
/** The caller has checked that the bill is the household's. */
export async function readBillBankTransaction(
  conn: Connection, // from @mikro-orm/core
  householdId: string,
  billId: string,
): Promise<BillBankTransactionDto | null>
```

- [ ] **Step 1: Write the failing int-spec.** `MikroORM.init(createMikroOrmConfig())` and raw inserts, as in `bill-source.int-spec.ts`; committed data is removed in `afterAll`. Two households `a` and `b` of one user. Helpers `addBill(row)`, `addImport(row)`, `addRow(importId, row)` as in `test/bank-bill-delete.e2e-spec.ts`. An import and its rows always share a household (foreign key), and each row has its own `row_index` and `fingerprint`. Default row: `type: 'expense'`, `status: 'created'`, `operation_date: '2026-06-05'`, `booking_date: '2026-06-07'`, `account_mask: '1234'`, `amount: '-55.69'`, `currency: 'MDL'`, `original_amount: '-2.80'`, `original_currency: 'EUR'`, `raw_merchant: 'LINELLA 222'`, `raw_description: 'P2P IVAN POPESCU'`, `balance_after: '99.00'`.

| Test | Assertion |
|---|---|
| `reads the operation of a bank bill` | `toEqual({ operation_date: '2026-06-05', booking_date: '2026-06-07', account_mask: '1234', amount: '-55.69', currency: 'MDL', original_amount: '-2.80', original_currency: 'EUR', raw_merchant: 'LINELLA 222' })`: exact, so no other column leaks |
| `reads a %s bill with a linked operation` (`photo`, `manual`, `bank`) | status `linked`, the object is returned |
| `keeps missing values null` | row without booking date, mask and original amount: these four fields are `null` |
| `shows a duplicate bank bill's operation on both bills` | the photo and its duplicate return equal objects |
| `answers null without an operation` | `null`, while another bill of the household has one |
| `ignores a %s row` (`new`, `already_imported`, `skipped`, `skipped_by_user`) | `null` |
| `ignores a deleted duplicate` | duplicate with `deleted_at`: `null` on the photo |
| `ignores a duplicate that is not a bank bill` | duplicate with `source: 'photo'` and a `linked` row: `null` on the original |
| `gives a duplicate nothing from its original` | photo is the duplicate, the bank bill the original: `null` on the photo |
| `hides the account and the text from another budget` | bill in `b`, statement in `a`: `account_mask` and `raw_merchant` `null`, the other six fields as in the first test |
| `hides them on the original of a moved bank bill too` | photo and its duplicate in `b`, statement in `a`: the same object as above on the photo |
| `gives the text of a %s row` (each `BankTransactionType`) | `'LINELLA 222'` for `expense`, `null` for the other four; `account_mask` is `'1234'` for all |

- [ ] **Step 2: Write the failing order tests.** Tell rows apart by `amount`; insert the expected one last, so insertion order cannot pass the test.

| Test | Rows | Expected |
|---|---|---|
| `prefers the bill's own operation` | duplicate's: this budget, `2026-06-01`; own: statement of the other budget, `2026-06-09` | own |
| `then the statement of this budget` | both own: other budget `2026-06-01`; this budget `2026-06-09` | this budget's |
| `then the earliest` | both own, this budget: `2026-06-09`, `2026-06-01` | `2026-06-01` |
| `then the first in the statement` | both own, one import, one date: `row_index` 5, then 2 | `row_index` 2 |

- [ ] **Step 3: Write the failing index test** `uses the indexes of both lookups`. Spy on `execute` of the connection to take the SQL and parameters the reader sends, run `explain` on them in a transaction with `set local enable_seqscan = off` (the `plan` helper of `test/db-indexes.int-spec.ts` shows how), and expect the plan to contain `bills_duplicate_of_id_index` and `bank_transactions_bill_id_index`. Also expect exactly one `execute` call per read.

- [ ] **Step 4: Run them**

Run: `E2E bill-bank-transaction`
Expected: FAIL, the module `./bill-bank-transaction` does not exist.

- [ ] **Step 5: Write the DTO.** Swagger on every field, nullable ones with `type: String, nullable: true`, currencies as `enum: Currency`. Descriptions must say: amounts are signed strings, negative is a charge; `account_mask` is null when the statement belongs to another household; `raw_merchant` is null then and for anything but an expense.

- [ ] **Step 6: Implement the reader.** The query decides the order and the hiding, so it is fixed here; the casts give the strings the DTO promises:

```sql
with source as (
  select ?::uuid as bill_id, 0 as step
  union all
  select b.id, 1 from bills b
   where b.duplicate_of_id = ? and b.status = 'duplicate'
     and b.source = 'bank' and b.deleted_at is null
)
select t.operation_date::text as operation_date,
       t.booking_date::text as booking_date,
       case when t.household_id = ? then t.account_mask end as account_mask,
       t.amount::text as amount,
       t.currency::text as currency,
       t.original_amount::text as original_amount,
       t.original_currency::text as original_currency,
       case when t.household_id = ? and t.type = 'expense'
            then t.raw_merchant end as raw_merchant
  from source s
  join bank_transactions t on t.bill_id = s.bill_id
 where t.status in ('created', 'linked')
 order by s.step, (t.household_id = ?) desc, t.operation_date, t.row_index, t.id
 limit 1
```

Parameters: bill, bill, household, household, household. Return `rows[0] ?? null`. Comment why duplicates are read (HAN-75 leaves the operation on the bank bill) and why the hiding is in SQL.

- [ ] **Step 7: Run the command of step 4 again.** Expected: PASS.

- [ ] **Step 8: Commit** `feat(bill): read the bank transaction of a bill (HAN-280)`

---

### Task 2: The field in every single-bill response

**Files:**
- Modify: `src/modules/bill/dto/bill-detail-response.dto.ts`, `src/modules/bill/bill-crud.service.ts`, `src/modules/bill/bill-crud.service.spec.ts` (mock only), `README.md`
- Test: `test/bill-bank-transaction.e2e-spec.ts` (new)

**Interfaces:**
- Consumes: `readBillBankTransaction(conn, householdId, billId)` and `BillBankTransactionDto` (Task 1).
- Produces: `BillDetailResponseDto.bank_transaction?: BillBankTransactionDto | null`. Optional in the class only because the drafts list shares it, as `duplicate_of` is.

All places that build or return a `BillDetailResponseDto`:

| Path | Code | Change |
|---|---|---|
| `POST /bills` | `createBill` | add the field |
| `GET /bills/:id` | `getBill` | add the field |
| `PUT /bills/:id` | `updateBill` | add the field |
| `POST /bills/:id/confirm` | `confirmBill` | add the field |
| `POST /bills/:id/mark-duplicate`, `/unmark-duplicate` | the controller calls `getBill` after the write | none, covered by `getBill` |
| `GET /bills/drafts` | `listDrafts` | none: the field stays absent |

- [ ] **Step 1: Check the table.** Run `grep -rn "toDetailDto\|BillDetailResponseDto" src --include=*.ts | grep -v spec`. A new caller that is not in the table gets the field if it answers with one bill.

- [ ] **Step 2: Write the failing e2e spec.** `createTestApp`, `registerUser` and the helpers of `test/bank-bill-delete.e2e-spec.ts`. `BLOCK` is the object of Task 1's first test, and rows are inserted with the same values.

| Test | Steps | Assertion |
|---|---|---|
| `GET shows the statement data` | bank bill with a `created` row | `bank_transaction` equals `BLOCK`; the response text contains neither `POPESCU` nor `99.00` |
| `GET answers null without a statement` | manual bill | `bank_transaction` is `null` |
| `POST answers null` | create a bill | 201, `bank_transaction` is `null` |
| `PUT keeps the data` | `PUT { description: 'x' }` on the bank bill | equals `BLOCK` |
| `confirm shows the data` | photo draft with a `linked` row, confirm with one line | 200, equals `BLOCK` |
| `mark and unmark follow the links` | photo and bank bill, both confirmed; mark the bank bill as a duplicate of the photo, `GET` the photo, unmark, `GET` the photo | mark answer `BLOCK`, photo `BLOCK`, unmark answer `BLOCK`, photo `null` |
| `the lists have no such field` | the draft with a row and the bank bill | no entry of `GET /bills/drafts` and `GET /bills` has the property `bank_transaction`; both lists are not empty |
| `a bill of another budget is not found` | the bank bill's id under another household of the user | 404 |

- [ ] **Step 3: Run it**

Run: `E2E bill-bank-transaction`
Expected: the new spec FAILS, `bank_transaction` is undefined. `the lists have no such field` and the 404 test already pass: they guard the next step.

- [ ] **Step 4: Add the DTO field** after `duplicate_of`: `@ApiPropertyOptional`, `type: BillBankTransactionDto`, `nullable: true`. The description says: the bank statement row behind the bill, its own or that of a bank bill marked as its duplicate; null when there is none; set on get, create, confirm, update, mark and unmark of one bill; absent in lists.

- [ ] **Step 5: Add the field in the four methods,** in the returned object after `duplicateInfo`, so it runs once the write has committed:

```ts
bank_transaction: await readBillBankTransaction(
  this.em.getConnection(),
  householdId,
  id, // bill.id in createBill
),
```

Leave `toDetailDto` alone. In `bill-crud.service.spec.ts` give `mockExecute` a default of `mockResolvedValue([])`: it now returns undefined, and the reader takes the first row.

- [ ] **Step 6: Document.** In `README.md`, to the paragraph on **`BankImport`** and **`BankTransaction`**, add: a single-bill response shows the row behind the bill as `bank_transaction`, also on a bill whose bank copy is marked as its duplicate; another household sees no account mask or bank text, and the bank text is shown only for expenses.

- [ ] **Step 7: Run the tests**

Run: `npm test -- bill-crud` and `E2E bill`
Expected: PASS, the existing bill tests included.

- [ ] **Step 8: Run every check**

Run: `npm run verify`, then `E2E` with no pattern.
Expected: both exit 0. `git diff --stat origin/dev -- src/migrations src/entities` prints nothing. If `npm run dup` goes over its threshold because of the new DTO, do not raise the threshold: remove the repetition or report it.

- [ ] **Step 9: Commit** `feat(bill): bank transaction data in the bill response (HAN-280)`, then `docker stop han280_postgres`.
