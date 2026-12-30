# HAN-81 Import Confirm Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task, test-driven. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `POST /households/:hid/bank-imports/:id/confirm` turns a pending statement into bank bills by the user's decisions, all or nothing.

**Architecture:** A pure function in `bank-import` decides what each row becomes. `BankBillService` in `bill` checks and writes the bills, on the line checks of the manual batch. `BankImportConfirmService` joins them in one transaction under a lock of the household and the import.

**Tech Stack:** NestJS 12, MikroORM 7, PostgreSQL 16, Express 5, Jest.

**Spec:** `docs/superpowers/specs/2026-12-30-han-81-import-confirm-design.md`.

## Global Constraints

- Actions are `create`, `skip`, `restore`. No `link`, no `bill_id`, no `candidate_bill`: linking and remembering the bank's name for a bill's shop are HAN-288.
- At most 5000 decisions; 2 to 20 parts in `split`; `name` 1 to 255 characters after trimming; JSON body 1 MB.
- A bill is in the currency of the purchase: `original_amount`/`original_currency` when the original currency differs from the account's, else the debited `amount`/`currency`, the bank's fee included, without the sign. Parts add up to that amount, compared in cents.
- The bank's text of anything but an `expense` never becomes a market, a market name, a line name or a description. `market_name_raw` of a bank bill stays empty.
- Bank text never enters a log or an error body: log the error's class and code only.
- `src/modules/bank-import/index.ts` never exports the confirm service: `household` imports that barrel, `bill` imports `household`, so it would be a cycle.
- No migration, no schema change.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, arch, jscpd, knip, Squawk or tsconfig settings or baselines. Another module is imported only through its `index.ts`.
- **Checks to run:** `npm run type-check`, `npx eslint --max-warnings 0 <changed files>`, and the tests of what changed, by path (e2e files included). Never the whole `npm run verify`, a full unit or e2e suite, or `npm run build`: GitHub CI runs them.
- Commits carry the configured git identity only: no `Co-Authored-By`, no «Generated with», no mention of Claude or AI. Do not push.

## Test Environment

Node 24 (`nvm use 24`), then `npm ci`: the worktree has no `node_modules`. Port 5432 belongs to another project (`keyword_suggestion_postgres`): never stop, change or connect to it. Start an own server:

```bash
docker run -d --rm --name han81_postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55481:5432 postgres:16-alpine
```

Below, `E2E` stands for this prefix, always followed by file paths. It runs `*.int-spec.ts` files too:

```bash
DB_HOST=127.0.0.1 DB_PORT=55481 DB_USER=postgres DB_PASSWORD=postgres E2E_DB_NAME=accounting_han81_e2e E2E_REDIS_DB=11 npm run test:e2e --
```

`UNIT` stands for `npm test --`. When finished: `docker stop han81_postgres`, and no other container.

## Review Focus

1. **A double click on «Подтвердить»:** two requests at once create one set of bills and both answer 200. Pinned in Task 4.
2. **Another member confirms an overlapping statement while this one is open:** the common operations become `already_imported`, never second bills. Pinned in Task 4.
3. **An unexpected database error while a shop is saved:** nothing is written, and neither the log nor the answer has the bank's text. Pinned in Task 4.
4. **A decision for every row of a half-year statement:** the body is over 100 KB and still works. Pinned in Task 5.
5. **A bill deleted after confirming, then a repeated request:** the bill does not come back. Pinned in Task 5.

---

### Task 1: Line checks without the manual DTO

A refactoring: the tests of the manual batch already pin the behaviour.

**Files:**
- Modify: `src/modules/bill/manual-batch-lines.ts`, `src/modules/bill/manual-bill-batch.service.ts`
- Test: `src/modules/bill/manual-bill-batch.int-spec.ts`, `test/manual-batch.e2e-spec.ts` (unchanged)

**Interfaces:**
- Produces, in `manual-batch-lines.ts`:

```ts
export interface LineTarget { sub_category_id?: string; category_id?: string; group_id?: string }
export interface LineSource extends LineTarget {
  amount: number;
  parts?: (LineTarget & { amount: number; note?: string })[];
  note?: string;
  market_id?: string;
}
/** The request's name of the parts, for error fields. */
export type PartsField = 'parts' | 'split';

rowParts(row: LineSource, index: number, partsField?: PartsField): BatchPart[]        // 'parts' by default
rowErrors(row: LineSource, index: number, refs: BatchRefs, partsField?: PartsField): ManualBatchRowErrorDto[]
addRowLines(bill: Bill, row: LineSource, index: number, found: { refs: BatchRefs; groups: Map<string, CategoryGroup> }): void
/** The live categories, sub-categories (with their category) and markets the rows name. */
loadBatchRefs(em: EntityManager, householdId: string, rows: LineSource[]): Promise<BatchRefs>
```

- [ ] **Step 1: Run the tests as they are.** `E2E src/modules/bill/manual-bill-batch.int-spec.ts test/manual-batch.e2e-spec.ts`. Expected: PASS.
- [ ] **Step 2: Refactor.** `loadBatchRefs` is the loading half of `ManualBillBatchService.checkRows`, moved; `checkRows` keeps the errors. `ManualBatchRowDto` satisfies `LineSource` as it is. `addRowLines` accepts a line without a target when the part or the row has a `note`, and still throws with neither; `''` counts as a note.
- [ ] **Step 3: Check.** The command of step 1, `npm run type-check`, ESLint on both files. Expected: PASS.
- [ ] **Step 4: Commit** `refactor(bill): line checks take any row, not only a manual one (HAN-81)`

---

### Task 2: The writer of bank bills

**Files:**
- Create: `src/modules/bill/bank-bill.service.ts`
- Modify: `src/modules/bill/bill.module.ts` (provide and export), `src/modules/bill/index.ts`, `src/modules/market/market.service.ts`
- Test: `src/modules/bill/bank-bill.int-spec.ts` (new)

**Interfaces:**
- Consumes: Task 1; `findLockedGroups`, `groupErrors`, `warmBillRates`; `MarketService.findOrCreate`, `rememberCategory`.
- Produces:

```ts
export interface BankExpense extends LineTarget {
  /** The decision its errors point at; null without one. */
  index: number | null;
  /** `YYYY-MM-DD` */
  bill_date: string;
  /** Positive, in `currency`. */
  amount: number;
  currency: Currency;
  /** The bank's text of a purchase; null for a transfer or a withdrawal. */
  merchant: string | null;
  /** The user's name of an expense without a shop. */
  name?: string;
  split?: (LineTarget & { amount: number })[];
  /** Whether a category the user chose becomes the shop's. */
  remember_category: boolean;
}
export interface CheckedExpenses {
  refs: BatchRefs;
  groups: Map<string, CategoryGroup>;
  errors: ManualBatchRowErrorDto[];
}

@Injectable()
export class BankBillService {
  /** Loads and locks what the expenses name; writes nothing and does not throw for a bad one. */
  check(em: EntityManager, householdId: string, expenses: BankExpense[]): Promise<CheckedExpenses>;
  /** One confirmed bill per expense, in their order, flushed. `checked` must have no errors. */
  create(em: EntityManager, by: { householdId: string; userId: string }, expenses: BankExpense[], checked: CheckedExpenses): Promise<Bill[]>;
  /** After the commit; never throws. */
  saveRates(householdCurrency: Currency, bills: Bill[]): Promise<void>;
}

// MarketService: reads in the caller's transaction when given one
findByNames(householdId: string, names: string[], em?: EntityManager): ...unchanged
```

`bill/index.ts` exports `BankBillService`, the type `BankExpense`, `rejectRows`, `ManualBatchPartDto`, `ManualBatchErrorResponseDto`, `ValidationErrorResponseDto`, `ManualBatchRowErrorDto`, for Tasks 3 to 5. Export each in the task that first uses it, so knip stays clean.

- [ ] **Step 1: Write the failing int tests.** Seed as `manual-bill-batch.int-spec.ts` does: household MDL, categories Food (with Bread) and Home, group Pets, `StubProvider`. `expense(over)` is 2026-06-05, 55.69 MDL, merchant `LINELLA 222`, index 0, `remember_category: true`.

| Test | Expense | Assertion |
|---|---|---|
| `writes a confirmed bank bill` | default | `source: 'bank'`, `status: 'confirmed'`, `bill_date`, amount `55.69`, MDL, `created_by` the user; market `Linella`; `market_name_raw` and `description` null; one line at position 0, `Linella`, `55.69`, no category |
| `finds the shop by another branch` | `LINELLA 222` and `LINELLA 35` | one market, both names recorded with source `bank` |
| `takes the category the shop remembers` | Linella remembers Food/Bread | line Food/Bread; the rule is unchanged |
| `prefers the user's category and remembers it` | the same, `category_id: Home` | line Home without a sub-category; the rule is Home, null, `user` |
| `does not remember when told not to` | `category_id: Home`, `remember_category: false` | line Home; the rule stays Food/Bread |
| `puts a group over the shop's category` | `group_id: Pets` | line Food/Bread with group Pets; the rule unchanged |
| `remembers the category, not the group` | `category_id: Home`, `group_id: Pets` | line Home and Pets; rule Home |
| `keeps other rows as the preview showed them` | two of Linella without a rule, the first with `category_id: Food` | lines Food and none; rule Food |
| `remembers the latest operation` | 06-07 Home, then 06-05 Food; on one day Food, then Home | Home both times |
| `splits` | 100.00: Pets 27, Food 30, Home 43 | three lines, positions 0 to 2, names `Pets`, `Food`, `Home`; no rule |
| `names a transfer without a shop` | `merchant: null`, `name: 'Аренда'` | no market; line and `description` `Аренда`; no row added to `markets` or `market_names` |
| `names a transfer by its category` | `merchant: null`, `category_id: Home` | line `Home`, `description` null, no rule anywhere |
| `ignores a remembered category deleted meanwhile` | Food soft-deleted | no category, no error |
| `reports every bad expense` | unknown category (index 0); Bread with Home (2); deleted group (3); 100 = 27 + 30 (5) | `check` gives `[0, category_id]`, `[2, sub_category_id]`, `[3, group_id]`, `[5, split]`; a bad group in part 1 has field `split.1.group_id` |
| `saves rates of foreign days only` | EUR on 06-05, MDL on 06-06 | the provider is asked for 06-05 only; a provider that throws does not reject |

- [ ] **Step 2: Run them.** `E2E src/modules/bill/bank-bill.int-spec.ts`. Expected: FAIL, no module.
- [ ] **Step 3: Implement.** `check`: `loadBatchRefs`, `rowErrors` and `groupErrors` with `'split'`, for the expenses with an index. `create`, in this order:
  1. `findByNames` in `em` for the distinct non-blank merchants: the rules as they are before anything is written. Load their categories with `loadBatchRefs`; one no longer there is no rule.
  2. `findOrCreate(em, householdId, { name: merchant }, MarketNameSource.BANK)` once per distinct merchant, in name order as the manual batch does.
  3. The bills with `addRowLines`: the user's category or sub-category, else the rule; with `split`, the parts only. `note` is `name`, else the market's name when there is no `split`. Flush.
  4. `rememberCategory` with source `user`, one per market, for the latest expense (`bill_date`, then the place in `expenses`) that has a market, no `split`, a category of the user and `remember_category`.
- [ ] **Step 4: Check.** `E2E src/modules/bill/bank-bill.int-spec.ts src/modules/market/market-names.int-spec.ts src/modules/market/market-category.int-spec.ts`, type-check, ESLint on the changed files. Expected: PASS.
- [ ] **Step 5: Commit** `feat(bill): write bills from bank operations (HAN-81)`

---

### Task 3: What each row becomes

**Files:**
- Create: `src/modules/bank-import/dto/confirm-bank-import.dto.ts`, `src/modules/bank-import/confirm-plan.ts`
- Test: `src/modules/bank-import/dto/confirm-bank-import.dto.spec.ts`, `src/modules/bank-import/confirm-plan.spec.ts` (both new)

**Interfaces:**
- Consumes: `BankExpense`, `ManualBatchPartDto`, `ManualBatchRowErrorDto` from `../bill`.
- Produces:

```ts
// confirm-bank-import.dto.ts
export enum ImportAction { CREATE = 'create', SKIP = 'skip', RESTORE = 'restore' }
export class ImportSplitPartDto extends OmitType(ManualBatchPartDto, ['note'] as const) {}
export class ImportDecisionDto {
  transaction_id!: string; action!: ImportAction;
  category_id?: string; sub_category_id?: string; group_id?: string;
  split?: ImportSplitPartDto[]; name?: string; remember_category?: boolean;
}
export class ConfirmBankImportDto { decisions!: ImportDecisionDto[] }

// confirm-plan.ts
export interface ConfirmPlan {
  /** In the order of the statement. */
  expenses: { row: BankTransaction; expense: BankExpense }[];
  skipped: BankTransaction[];
  errors: ManualBatchRowErrorDto[];
}
/**
 * `rows` are the import's, after the second search for duplicates; `before` is
 * each row's status ahead of it, by id. `spent` holds the ids of rows whose
 * operation is a bill already.
 */
export function planConfirm(rows: BankTransaction[], before: Map<string, BankTransactionStatus>, spent: Set<string>, decisions: ImportDecisionDto[]): ConfirmPlan
```

- [ ] **Step 1: Write the failing DTO tests**, in the style of `manual-batch.dto.spec.ts`: accepts `{ decisions: [] }` and each action alone; refuses a missing `decisions`, 5001 decisions, a bad uuid, the action `link`, 1 and 21 parts, a part without a target, a part of 0 or 1.234, `name` of spaces or 256 characters, `remember_category: 'yes'`; trims `name`; takes `null` in an optional field.
- [ ] **Step 2: Write the failing plan tests.** Rows are plain objects; `P` is a purchase of −55.69 MDL (`LINELLA 222`, `new`), `T` a transfer of −100.00 MDL (`P2P de iesire`, `skipped`), `I` an income of 10.00 (`skipped`), `D` a purchase `already_imported`.

| Test | Input | Assertion |
|---|---|---|
| `follows the groups without decisions` | P, T, I, D, `[]` | one expense for P: index null, `55.69`, MDL, its text as `merchant`, `remember_category: true`; nothing skipped, no errors |
| `takes the currency of the purchase` | P with −831.16 MDL, original −40.70 EUR | `40.70`, EUR |
| `takes the debited amount in the account's currency` | `restore` a withdrawal of −5005.00 MDL, original −5000.00 MDL | `5005.00`, MDL |
| `passes the user's choice on` | `create` P with category, group, `remember_category: false` | the same fields, index 0 |
| `skips any row` | `skip` P, T, D | all three in `skipped`, no expenses |
| `restores a transfer` | `restore` T with `name` | `merchant: null`, `name`, `100.00` |
| `restores with a category, a group or parts alone` | three cases | no errors |
| `restores a purchase that came before` | `restore` D without fields | an expense with its `merchant`; no name needed |
| `leaves a row found again` | P is `already_imported` now, `new` in `before`; `create`, then no decision | no expense, not skipped, no error |
| `restores and skips a row found again` | T `already_imported` now, `skipped` in `before` | `restore` gives an expense, `skip` skips |
| `keeps the order of the statement` | decisions in reverse | expenses by `row_index` |
| `treats null as absent` | `create` P with `category_id: null`, `split: null` | as without them |

Errors, as `[index, field]`, all from one call unless they exclude each other:

| Decision | Error |
|---|---|
| an id of no row | `transaction_id` |
| the second decision for a row | `transaction_id` |
| `create` for T or for D (`already_imported` in `before`) | `action` |
| `restore` for P | `action` |
| `restore` for I, or any received amount | `action` |
| `restore` for a row in `spent` | `action` |
| `restore` T with no name, category, group or `split` | `name` |
| `name` with `create`, or with `restore` of a purchase | `name` |
| `category_id`, `sub_category_id` or `group_id` with `split` | that field |
| any of `category_id`, `sub_category_id`, `group_id`, `split`, `name` with `skip` | that field |

`remember_category` is never an error: it acts only where there is something to remember.

- [ ] **Step 3: Run them.** `UNIT confirm-bank-import.dto confirm-plan`. Expected: FAIL.
- [ ] **Step 4: Implement.** A bad decision adds its errors and yields neither an expense nor a skip. Handle the actions in one `switch`, so that `link` is one more case. Messages never quote the bank's text.
- [ ] **Step 5: Check.** The command of step 3, type-check, ESLint on the new files. Expected: PASS.
- [ ] **Step 6: Commit** `feat(bank-import): decide what each row of a statement becomes (HAN-81)`

---

### Task 4: Confirming in one transaction

**Files:**
- Create: `src/modules/bank-import/bank-import-confirm.service.ts`
- Modify: `src/modules/bank-import/bank-import.module.ts` (provider, `BillModule`), `src/modules/bank-import/bank-import.errors.ts`, `src/modules/bank-import/bank-import-preview.service.ts`, `src/modules/bank-import/bank-import-upload.service.ts`, `src/modules/bank-import/bank-import.service.ts` (class comment), `src/entities/bank-transaction.entity.ts`
- Test: `src/modules/bank-import/bank-import-confirm.int-spec.ts` (new)

**Interfaces:**
- Consumes: `planConfirm`, `BankBillService`, `rejectRows`, `BankTransactionDedupService.markAlreadyImported`, `toImportDto`, `countByStatus`.
- Produces:

```ts
// bank-import-confirm.service.ts
confirm(args: { householdId: string; userId: string; importId: string; decisions: ImportDecisionDto[] }): Promise<BankImportDto>

// bank-import.errors.ts
/** The 409 of an import that is not pending; `message` says what was refused. */
importNotPending(status: BankImportStatus, message: string): ConflictException
/** Class and code of an error: its message may quote the bank's text. */
errorLabel(err: unknown): string

// bank-transaction.entity.ts: the names of both unique indexes, used in their expressions
export const BANK_TRANSACTIONS_FINGERPRINT_UNIQUE = 'bank_transactions_household_fingerprint_unique';
export const BANK_TRANSACTIONS_BANK_TX_ID_UNIQUE = 'bank_transactions_household_bank_tx_id_unique';
```

- [ ] **Step 1: Write the failing int tests.** Build the service by hand and commit the data, as `bank-import-upload.int-spec.ts` does; a statement's rows need real fingerprints (`fingerprintRows`), so that two imports can overlap.

| Test | Assertion |
|---|---|
| `confirms a statement` | purchase, transfer, income, `[]`: `confirmed`, `confirmed_at` set, counts `created: 1, skipped: 2`; the purchase has `bill_id`, the others null; one bill |
| `applies every kind of decision` | skip, restore «Аренда», split, create with a category: counts `skipped_by_user: 1, created: 3`; the restored row keeps `type: 'transfer'` |
| `returns the same result again` | a second call with other decisions, one of an unknown id: the same answer, the same number of bills |
| `confirms once when asked twice at once` | `Promise.all` of two calls: equal answers, one set of bills |
| `writes nothing when a decision is bad` | one good decision, one of an unknown row, one of an unknown category: 400, `errors` with indexes 1 and 2; import `pending`, rows, bills, markets and `market_names` as before |
| `does not confirm` (`cancelled`, `failed`, `processing`) | 409 `{ reason: 'not_pending', status }` |
| `does not find` | an unknown import and one of another household: 404 |
| `refuses a deleted household` | `deleted_at` set: 404, no bills |
| `waits for a delete of the household` | another transaction holds it `for no key update`, sets `deleted_at` and commits: 404, no bills |
| `marks what another statement brought meanwhile` | both pending, the first confirmed: the common purchase is `already_imported` with `duplicate_of_id`, also with an explicit `create`; one bill |
| `retries after losing a race` | another transaction inserts a confirmed import with the same operation `created`, does not lock the household and commits once ours waits (`pg_stat_activity.wait_event_type = 'Lock'`): the row ends `already_imported`, one bill for it |
| `restores a purchase whose bill was deleted` | the original is `skipped_by_user`: a new bill, `created`, `duplicate_of_id` null |
| `does not restore what is a bill already` | the original is `created`: 400, field `action`. The same when `duplicate_of_id` points at a skipped row and a third import holds it as `created` |
| `does not wait for rates` | `saveRates` never settles: the call still answers |
| `keeps the bank's text out of logs` | `BankBillService.create` rejects with a `DriverException` whose message has `P2P IVAN`: 500 without it, no `Logger` call has it, the import stays `pending` |

- [ ] **Step 2: Run them.** `E2E src/modules/bank-import/bank-import-confirm.int-spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement one attempt** in `em.fork().transactional`:
  1. `select currency from households where id = ? and deleted_at is null for no key update`; no row → `NotFoundException`. Then the import with `PESSIMISTIC_WRITE`, as `cancel()`; populate `created_by` in a query of its own, as an outer join cannot be locked.
  2. The rows by `row_index`. `confirmed` → answer with their counts. Not `pending` → `importNotPending`.
  3. Remember the statuses, call `markAlreadyImported`, which refreshes the loaded rows.
  4. `spent`: of the rows with a `restore`, those whose operation another row of the household holds as `created` or `linked`, by `duplicate_of`, by `fingerprint` when both have no `bank_tx_id`, or by `bank_tx_id`. One query.
  5. `planConfirm`, `BankBillService.check`; all errors together, sorted by `index`, go to `rejectRows`.
  6. `BankBillService.create`; each row gets `created`, its bill and no `duplicate_of`; each skipped one `skipped_by_user` and no `duplicate_of`; the import `confirmed` and `confirmed_at`. Flush and answer with `toImportDto`.
- [ ] **Step 4: Implement around it.** A `UniqueConstraintViolationException` of one of the two indexes runs the attempt again on a new fork, three attempts in all. After the commit: `void this.bills.saveRates(...)`. An `HttpException` goes out as it is; anything else is logged with `errorLabel` and becomes an `InternalServerErrorException` with a fixed message and no `cause`. The preview uses `importNotPending`, the upload `errorLabel`.
- [ ] **Step 5: Check.** `E2E src/modules/bank-import/bank-import-confirm.int-spec.ts src/modules/bank-import/bank-import-upload.int-spec.ts test/bank-import-schema.int-spec.ts test/bank-import-preview.e2e-spec.ts`, type-check, ESLint on the changed files. An entity file changed, so check the drift on a database of its own:

```bash
docker exec han81_postgres createdb -U postgres accounting_han81
export DB_HOST=127.0.0.1 DB_PORT=55481 DB_USER=postgres DB_PASSWORD=postgres DB_NAME=accounting_han81
npm run migration:up && npm run migration:drift
```

Expected: PASS, no drift. Unset the variables afterwards.
- [ ] **Step 6: Commit** `feat(bank-import): confirm a statement in one transaction (HAN-81)`

---

### Task 5: The route, warnings and docs

**Files:**
- Create: `src/modules/bank-import/dto/statement-warning.dto.ts` (`StatementWarningDto` moves here from the preview DTO, or the two DTO files would import each other)
- Modify: `src/modules/bank-import/bank-import.controller.ts`, `src/modules/bank-import/decorators/api-responses.decorator.ts`, `src/modules/bank-import/dto/bank-import-preview.dto.ts`, `src/modules/bank-import/dto/bank-import-response.dto.ts`, `src/modules/bank-import/bank-import.service.ts` (`get`), `src/app.setup.ts`, `README.md`
- Test: `test/bank-import-confirm.e2e-spec.ts` (new), `test/bank-imports.e2e-spec.ts`

**Interfaces:**
- Consumes: `BankImportConfirmService.confirm` (Task 4), `ConfirmBankImportDto` (Task 3).
- Produces: `POST :id/confirm` → 200 `BankImportDto`; `BankImportDetailDto.warnings: StatementWarningDto[]`.

- [ ] **Step 1: Write the failing e2e tests.** The app takes `StubProvider`, as `test/manual-batch.e2e-spec.ts`; `resetThrottling` before each. `JUNE` is the PDF of June to November.

| Test | Assertion |
|---|---|
| `turns a statement into bills` | upload `JUNE`, confirm `[]`: 200, `confirmed`, `total: 420`, `created: 366`, `skipped: 54`; the bills list holds 366, all `source: 'bank'`; the purchase of 2026-07-05 is 17.37 EUR; the preview is 409; the same request again gives an equal body and still 366 bills |
| `counts a purchase once in the dashboard` | one row of 55.69 MDL: the dashboard total of its month is 55.69, also after a repeated confirm |
| `offers the photo of the same purchase as a duplicate` | a confirmed photo bill, the same shop, sum and date, then confirm: `duplicate-suggestions` holds the pair |
| `shows the operation behind a restored transfer` | restore as «Аренда»: `GET` of the bill has no market, `description: 'Аренда'`, and `bank_transaction.raw_merchant: null` |
| `takes a decision for every row` | `JUNE`, each of the 366 purchases split in two parts with a category and a group each; the body is over 100 000 bytes: 200, `created: 366` |
| `refuses a body over 1 MB` | 413, the import stays `pending` |
| `lists every bad row` | 400, `errors` with two indexes |
| `refuses a malformed decision` | the action `link`: 400, `message` is an array |
| `does not bring a deleted bill back` | confirm, delete the bill, confirm: `created: 0`, `skipped_by_user: 1`, no bills |
| `lets any member confirm` | a second member 200; no token 401; an outsider 403; an import of another household 404 |
| `raises the budget revision` | it is higher after confirming |

In `bank-imports.e2e-spec.ts`: `GET :id` of a confirmed import has its `warnings` with `text`, of one without them `[]`; the list still has no `warnings`. Change the test `shows a failed import of an unknown bank` accordingly.
- [ ] **Step 2: Run them.** `E2E test/bank-import-confirm.e2e-spec.ts test/bank-imports.e2e-spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The route with `@HttpCode(HttpStatus.OK)`. In `configureApp`: `app.useBodyParser('json', { limit: '1mb' })`, before the pipes. Not a parser mounted on this path alone: Nest recognizes parsers by the function's name and would then leave the other routes without one. Swagger: 200, 400 as `oneOf` of `ManualBatchErrorResponseDto` and `ValidationErrorResponseDto`, 401, 403, 404, 409 `ImportNotPendingDto`, 413; the split's description says which amount its parts add up to.
- [ ] **Step 4: Document** in `README.md`: the route in the table; under it the defaults, the three actions, the currency, what is remembered, the repeat, the 400 by row; `warnings` in `GET :id`. Correct the sentence that calls `warnings` a part of the preview only.
- [ ] **Step 5: Check.** The command of step 2 plus `test/bank-import-upload.e2e-spec.ts test/bank-import-preview.e2e-spec.ts test/http-hardening.e2e-spec.ts test/manual-batch.e2e-spec.ts src/modules/bill/bank-bill.int-spec.ts src/modules/bank-import/bank-import-confirm.int-spec.ts`; `UNIT confirm-bank-import.dto confirm-plan bank-import`; type-check; ESLint on every changed file. Expected: PASS.
- [ ] **Step 6: Commit** `feat(bank-import): confirm an import over HTTP (HAN-81)`, then `docker stop han81_postgres`.
