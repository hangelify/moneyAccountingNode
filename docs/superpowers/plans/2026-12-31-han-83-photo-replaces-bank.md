# HAN-83 Photo Bill Replaces a Bank Expense Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task, test-driven. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Confirming a photo bill replaces the bank expense of the same purchase at once when the match is sure, and offers it when it is not.

**Architecture:** A new file of the bill module reads bank expenses with their operations and rates them with `matchBankToBill`, the HAN-75 matcher. `BillDuplicatesService` uses it for the suggestions, the pairs list and the replacement, which runs inside the transaction of `BillCrudService.confirmBill` under the household lock. A replaced expense is an ordinary duplicate (`duplicate_of_id`); its operation is not touched.

**Tech Stack:** NestJS, MikroORM 7, PostgreSQL 16, class-validator, Jest.

**Spec:** `docs/superpowers/specs/2026-12-31-han-83-photo-replaces-bank-design.md`.

## Global Constraints

- No migration, no entity change. `bank_transactions` is never written here.
- Automatic replacement: only while confirming a bill with `source = photo`, at most one bank expense, all conditions of the spec section «Сразу, без пользователя».
- Lock order: household, bills by id, markets and groups, lines.
- A statement of another household: its `raw_merchant` is not selected, the query itself leaves it out.
- At most 5 `possible_duplicates` and 100 pairs. The number of queries does not depend on the number of bills.
- Constructors of `BillCrudService` and `BillDuplicatesService` do not change: 18 spec files call them.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, arch, jscpd, knip, Squawk or tsconfig settings or baselines. Another module is imported only through its `index.ts`; no import cycles, type imports included.
- **Checks to run:** `npm run type-check`, `npx eslint --max-warnings 0 <changed files>`, and the tests of what changed, by path (e2e files included). Never the whole `npm run verify`, a full unit or e2e suite, or `npm run build`: GitHub CI runs them.
- Commits carry the configured git identity only: no `Co-Authored-By`, no «Generated with», no mention of Claude or AI authorship. Do not push.

## Test Environment

Node 24 (`nvm use 24`), then `npm ci` if there is no `node_modules`. Port 5432 belongs to another project: never stop, change or connect to it. Start an own server:

```bash
docker run -d --rm --name han83_postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55483:5432 postgres:16-alpine
```

Below, `E2E` stands for this prefix, always followed by file paths. It runs `*.int-spec.ts` files too:

```bash
DB_HOST=127.0.0.1 DB_PORT=55483 DB_USER=postgres DB_PASSWORD=postgres E2E_DB_NAME=accounting_han83_e2e E2E_REDIS_DB=13 npm run test:e2e --
```

`UNIT` stands for `npm test --`. «Check» at the end of a task means: the tests named there, type-check, ESLint on the changed files, all green. When finished: `docker stop han83_postgres`, and no other container.

## Review Focus

1. **Two photos of one receipt, two equal bank expenses:** the second photo replaces nothing by itself. Pinned in Task 3.
2. **The statement is confirmed at the same moment as the photo:** the purchase is counted once in either order. Pinned in Task 3.
3. **A deadlock retry:** the draft's lines are written once and nothing of the failed attempt stays. Pinned in Task 3.
4. **The replaced expense came from another budget's statement:** no bank text in the answer or in the comparison. Pinned in Tasks 1 and 3.
5. **Undo, then a later photo or a reread:** the refused pair never returns, other pairs of both bills do. Pinned in Task 5.

## Files

| File | Responsibility |
|---|---|
| `src/modules/bill/free-bills.ts` (new) | SQL conditions `IS_CONFIRMED`, `IS_FREE`, moved out of `bank-link.service.ts` |
| `src/modules/bill/candidate-rows.ts` (new) | `CANDIDATE_SELECT` and its mapping, moved out of `bill-duplicates.service.ts` |
| `src/modules/bill/bank-pairs.ts` (new) | bank expenses that may be a bill's purchase, and the reverse |
| `src/modules/bill/bill-duplicates.ts` | reasons of ordinary pairs; merges both kinds of matches; pure |
| `src/modules/bill/bill-duplicates.service.ts` | suggestions, replacing, what was replaced, unmark |
| `src/modules/bill/bill-crud.service.ts` | the confirm transaction and `replaced_bill` in answers |
| `src/common/utils/lock-household.ts` | moved from `src/modules/bank-import/` |

---

### Task 1: Bank expenses among the suggestions of a bill

**Files:**
- Create: `src/modules/bill/free-bills.ts`, `src/modules/bill/candidate-rows.ts`, `src/modules/bill/bank-pairs.ts`
- Modify: `bank-link.service.ts`, `bill-duplicates.ts`, `bill-duplicates.service.ts`, `bank-bill-match.ts`, `dto/bill-duplicates.dto.ts` (all in `src/modules/bill/`), `src/modules/bank-import/dto/bank-import-preview.dto.ts`
- Test: `src/modules/bill/bank-pairs.int-spec.ts` (new), `bill-duplicates.spec.ts`, `bill-duplicates.int-spec.ts`

**Interfaces:**
- Consumes: `matchBankToBill`, `billedSum`, `BillToMatch`, `BankBillMatch` of `bank-bill-match.ts`.
- Produces:

```ts
// bill-duplicates.ts; MatchReason and its two parts move here, bank-bill-match.ts re-exports MatchReason
export interface RankedCandidate { row: CandidateRow; match: DuplicateMatch; reasons: MatchReason[]; distance: number }
// CandidateRow gets `source: BillSource`; rankCandidates returns RankedCandidate[]
/** One list, each bill once: the better match, the reasons of the operation; fiscal, strong, weak, then the nearest day, then the newest. */
export function mergeCandidates(ordinary: RankedCandidate[], bank: RankedCandidate[], limit: number): RankedCandidate[]

// bank-pairs.ts; `em` may be in a transaction, both read in it
export interface BankHit {
  /** The bank expense of `findBankBills`, the other bill of `findReceipts`. */
  row: CandidateRow;
  match: BankBillMatch;       // level strong or weak
  /** The expense has the sum and currency the import gave it, and no live duplicate. */
  untouched: boolean;
}
/** Live confirmed bank expenses that may be the purchase of `probe`: the nearest day, then operation_date, row_index, id. None when the saved bill `billId` has an operation; dismissed pairs with it are left out. */
export function findBankBills(em: EntityManager, householdId: string, probe: BillToMatch, billId?: string): Promise<BankHit[]>
/** The reverse: free photo and manual bills that may be the purchase of a bank expense. */
export function findReceipts(em: EntityManager, householdId: string, bankBillId: string): Promise<BankHit[]>

// PossibleDuplicateDto
source!: BillSource;
reasons?: MatchReason[];   // absent in duplicate_of
```

- [ ] **Step 1: Write the failing unit tests.** `rankCandidates` reasons: equal sum and shop `['same_amount', 'same_market']`; another name `other_market`; a name missing on either side `unknown_market`; a fiscal match with different sums has the shop reason only. `mergeCandidates`: a bill in both lists appears once, with the better `match` and the reasons of the bank list; a strong bank hit a day away goes before a weak one of the same day; `limit` cuts after merging.
- [ ] **Step 2: Write the failing int tests of `findBankBills`** (helpers as in `bank-link.int-spec.ts`; the operation is 55.69 MDL, 5 June, booked 7 June, `LINELLA 222`):

| Test | Assertion |
|---|---|
| `finds the expense of a purchase` (`it.each`) | photo of 5 June, 4 June, 8 June: `strong`; 3 and 9 June: nothing |
| `counts a fee as the same sum` | debited 5005, purchase 5000, bill 5005: a photo of 5000 is `strong`, `untouched` |
| `compares a purchase abroad in its currency` | 40.70 EUR: found; 831.16 MDL: not |
| `doubts` (`it.each`) | another shop, no shop, a tip of 10% on the day: `weak` with their reasons; a tip the day after, a tip over 15%: nothing |
| `leaves an expense out` (`it.each`) | deleted, duplicate, another household's, without an operation, dismissed with `billId` |
| `tells an edited expense` | sum changed, currency changed, a live duplicate: `untouched: false`; a deleted duplicate: `true` |
| `finds nothing for a bill that has an operation` | `billId` with its own, and with one on its live duplicate |
| `does not read the text of another budget` | the statement is of another household, the text equals the photo's shop, the expense is in shop `X`: `weak`; with the photo in `X`: `strong` |
| `orders them` | nearest day, then the earlier operation, then the row |
| `asks once` | one `execute` for 1 and for 30 expenses |

- [ ] **Step 3: Write the failing int tests** of `findReceipts` (a photo and a manual bill are found; one with an operation, a bank bill and a dismissed one are not) and of the service in `bill-duplicates.int-spec.ts`: a draft with a date the user can trust, a confirmed photo, a manual bill and the bank expense itself all list the other side a day apart; a draft with an inferred date asks no bank query; a day-apart pair of two photos is still not listed; `source` and `reasons` are there; `duplicate_of` has `source` and no `reasons`; never more than 5.
- [ ] **Step 4: Run them.** `UNIT bill-duplicates`; `E2E src/modules/bill/bank-pairs.int-spec.ts src/modules/bill/bill-duplicates.int-spec.ts`. Expected: FAIL.
- [ ] **Step 5: Implement.** The query starts from the household's `source = 'bank'` confirmed bills joined to `bank_transactions` by `bill_id` with status `created` or `linked`. SQL keeps a superset: the bill's date between `operation_date - 1` and `greatest(operation_date, booking_date) + 1`, and `abs(amount)` or `abs(original_amount)` from the bill's sum up to 1.16 of it; `matchBankToBill` decides. The charge gets `market_id` of the expense and `raw_merchant` as `case when t.household_id = b.household_id and t.type = 'expense' then t.raw_merchant else coalesce(m.name, '') end`. `untouched` compares `billedSum` with the expense in cents. `findCandidates` calls `findBankBills` unless `fiscalOnly` or the probe's currency is null; `candidatesForBill` calls `findReceipts` for a saved bank bill instead. `CandidateBillDto` keeps its own `source` and `reasons`.
- [ ] **Step 6: Check.** The commands of step 4, `UNIT bank-bill bill-crud bill.controller bank-import-preview`, `E2E src/modules/bill/bank-link.int-spec.ts src/modules/bill/manual-bill-batch.int-spec.ts src/modules/bill/batch/bill-batch.service.int-spec.ts`. Tests that list a suggestion's exact fields get the two new ones.
- [ ] **Step 7: Commit** `feat(bill): suggest bank expenses a day apart, with a fee or a tip (HAN-83)`

---

### Task 2: Bank pairs in the budget's list

**Files:**
- Modify: `src/modules/bill/bank-pairs.ts`, `bill-duplicates.service.ts`, `dto/bill-duplicates.dto.ts`
- Test: `src/modules/bill/bill-duplicates.int-spec.ts`

**Interfaces:**
- Produces:

```ts
// bank-pairs.ts
export interface BankPair { bankBillId: string; otherId: string; match: BankBillMatch }
/** Every bank expense with the free photo and manual bills that may be its purchase, dismissed pairs left out; the range is of both bills' dates. */
export function findBankPairs(em: EntityManager, householdId: string, range: { date_from?: string; date_to?: string }): Promise<BankPair[]>
// DuplicatePairDto
reasons!: MatchReason[];   // of the pair; its two bills have `source` and no `reasons`
```

- [ ] **Step 1: Write the failing tests of `suggestions`:** a bank pair a day apart, one with a fee and one with a tip are listed with `match`, `reasons` and both `source`; a pair both ways of matching find is listed once; `bill.id < other.id` still holds; a dismissed pair, a photo with an operation (day apart) and two bank expenses a day apart are not listed; `date_from` and `date_to` cut both bills; the cap stays 100; 1 and 20 bank expenses make the same number of queries.
- [ ] **Step 2: Run them.** `E2E src/modules/bill/bill-duplicates.int-spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Two equi-joins united: currency and equal sum (purchase, or debited when the currencies are the same) within the days of the operation; currency and the day of the operation for tips. Share the SQL of the charge with Task 1. Clean each name once (`nameKey`, `ratePair`). Ordinary and bank pairs are keyed by both ids; the better match wins, the bank reasons are kept.
- [ ] **Step 4: Check.** The command of step 2, `E2E test/bank-import-confirm.e2e-spec.ts test/bill-delete.e2e-spec.ts test/household-shared-delete.e2e-spec.ts`.
- [ ] **Step 5: Commit** `feat(bill): list bank pairs among the budget's duplicates (HAN-83)`

---

### Task 3: Replacing at confirmation

**Files:**
- Create: `src/common/utils/lock-household.ts` (moved from `src/modules/bank-import/lock-household.ts`; its two importers follow)
- Modify: `src/modules/bill/bill-crud.service.ts`, `bill-duplicates.service.ts`, `bank-pairs.ts`, `dto/bill-detail-response.dto.ts`
- Test: `src/modules/bill/bill-replace-bank.int-spec.ts` (new), `bill-crud.service.spec.ts`, `bill-confirm.int-spec.ts`

**Interfaces:**
- Consumes: `findBankBills`, `linkAsDuplicate`, `withRetries`, `lockHousehold`.
- Produces:

```ts
// BillDuplicatesService
/** Locks by id the bills of `ids` and, with `purchase`, the bank expenses that may be it. */
lockForConfirm(em: EntityManager, householdId: string, ids: string[], purchase?: { amount: number; bill_date: string }): Promise<void>
/** Makes the sure bank expense of a flushed, confirmed photo bill its duplicate; the caller flushes. */
replaceSureBankBill(em: EntityManager, bill: Bill, householdId: string): Promise<void>
/** The live bank expense marked as a duplicate of the bill, in the order of `readBillBankTransaction`. */
replacedBy(householdId: string, bill: Bill): Promise<ReplacedBillDto | null>
// findCandidates: new options `em?: EntityManager` (reads in its transaction) and `receiptsOnly?: boolean` (no bank expenses)
// dto/bill-duplicates.dto.ts
export class ReplacedBillDto extends OmitType(PossibleDuplicateDto, ['match', 'reasons']) {}
// BillDetailResponseDto
replaced_bill?: ReplacedBillDto | null;
```

- [ ] **Step 1: Write the failing int tests:**

| Test | Assertion |
|---|---|
| `replaces the bank expense` | it is `duplicate` of the photo, its sum, lines, market unchanged; the row is unchanged (`created`, its `bill_id`); the answer has `replaced_bill` with exactly seven fields and `bank_transaction.linked: false`; the revision grew by 1 |
| `replaces an expense with a fee` | 5005 and 5000: only 5000 is counted |
| `takes what the user confirmed` | the draft's sum, date and shop were wrong, the request's match; and the reverse: nothing replaced |
| `replaces nothing in doubt` (`it.each`) | another shop, no shop, a tip, an edited sum, a live duplicate, a dismissed pair: both `confirmed`, listed in `possible_duplicates` except the dismissed one |
| `replaces nothing for a manual bill` | a draft with `source: manual`; and `createBill` |
| `replaces nothing when a counted receipt looks the same` (`it.each`) | another photo or manual bill with the same receipt ids, or with the same sum, day and shop; two bank expenses: both stay |
| `is not stopped by another receipt` (`it.each`) | the same register with another number; a dismissed look-alike; an equal sum in another shop |
| `replaces one of two` | the nearest day; on one day the upper row |
| `leaves duplicate_of_id as it was` | the photo is a duplicate of the bank expense, a second sure expense stays `confirmed` |
| `replaces nothing later` | `updateBill` that makes the pair sure; `unmarkDuplicate` |
| `returns the expense with a delete of the photo` | `confirmed`, `duplicate_of_id` null, the row unchanged |
| `hides the statement of another budget` | the expense was moved here: replaced by its shop, no `account_mask` or `raw_merchant` in the answer |
| `names what was replaced` | `getBill` and `updateBill` of the photo; two bank duplicates: the first by the order, the next after its undo; `null` for a draft, the duplicate itself, a bank original and a bill without one; an expense marked by hand counts; `listDrafts` has no field |

- [ ] **Step 2: Write the failing race tests** (`describe('at the same time')`; block with a transaction that holds the row, as `inTheWayOf` in `bank-unlink.int-spec.ts`):

| Test | Assertion |
|---|---|
| `two photos of two receipts, one expense` | both 200, one replaced it |
| `the same confirm twice` | one 200, one 409, the lines written once |
| `with a delete of the expense`, `with an edit of its sum` | nothing replaced, the photo is `confirmed` |
| `with the confirmation of a statement` | a photo and `BankImportConfirmService` in both orders: one counted bill, one `created` or `linked` row |
| `tries again after a deadlock` | the first attempt ends in `40P01`: 200, the lines written once, no leftover market; three times: the error, the draft and its lines unchanged |
| `with a delete of the budget` | 404, still a draft |

- [ ] **Step 3: Run them.** `E2E src/modules/bill/bill-replace-bank.int-spec.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** `confirmBill` becomes `withRetries` around an attempt with its own `this.em.fork()`. `findLineCategories` and the finders it calls take the `em` to read with, so that no entity of another attempt gets into the transaction. In the transaction: `lockHousehold`; `lockForConfirm` with the draft, `duplicate_of_id` and, without it, the purchase of the request; then the body as it is. The lock is one `select … order by id for update` whose sum and day conditions are those of Task 1; what was locked is read again by a separate statement, because the locking one does not see what it waited for. For a photo without `duplicate_of_id`: flush as `CONFIRMED` first (`linkAsDuplicate` checks the original's status), then `replaceSureBankBill`: stop when `findCandidates` with `receiptsOnly`, `excludeBillId` and `em` has a `fiscal` or `strong` match; take the first hit of `findBankBills` that is `strong` and `untouched`; `linkAsDuplicate(em, expense, bill.id, householdId)`. `replaced_bill` comes from `duplicateInfo`, which every single-bill answer uses already. The mocks of `bill-crud.service.spec.ts` get `fork` and the new methods.
- [ ] **Step 5: Check.** The command of step 3, `UNIT bill-crud`, `E2E src/modules/bill/bill-confirm.int-spec.ts src/modules/bill/bill-line-order.int-spec.ts src/modules/bill/line-groups.int-spec.ts src/modules/bill/bill-source.int-spec.ts src/modules/bill/bill-duplicates.int-spec.ts src/modules/bank-import/bank-import-confirm.int-spec.ts src/modules/bank-import/bank-unlink.int-spec.ts`.
- [ ] **Step 6: Commit** `feat(bill): a confirmed photo replaces the bank expense of its purchase (HAN-83)`

---

### Task 4: The user names the expense

**Files:**
- Modify: `src/modules/bill/dto/confirm-bill.dto.ts`, `bill-crud.service.ts`, `bill-duplicates.service.ts`
- Test: `dto/confirm-bill.dto.spec.ts`, `bill-replace-bank.int-spec.ts`

**Interfaces:**
- Produces:

```ts
// ConfirmBillDto
replaces_bill_id?: string | null;   // uuid
// BillDuplicatesService
/** Makes the bank expense the user named a duplicate of the flushed, confirmed bill; the caller flushes. */
replaceBankBill(em: EntityManager, bill: Bill, bankBillId: string, householdId: string): Promise<void>
```

- [ ] **Step 1: Write the failing DTO tests:** a uuid, `null` and no field pass; `'x'` is `replaces_bill_id.isUuid`.
- [ ] **Step 2: Write the failing int tests:**

| Test | Assertion |
|---|---|
| `replaces the named expense` (`it.each`) | another shop, a tip, an edited sum, another sum and date, a dismissed pair: a duplicate of the photo |
| `replaces only the named one` | another expense is sure: it stays `confirmed` |
| `takes its duplicates along` | they point at the photo |
| `refuses` (`it.each`) | with `duplicate_of_id`, even the same id: 400; a photo, a manual bill, a bank duplicate, the draft itself: 400; unknown, deleted, another budget's: 404; the draft, its lines and all bills unchanged |
| `answers 409 for a confirmed bill first` | whatever `replaces_bill_id` is |
| `waits for a delete of the expense` | 404, still a draft |

- [ ] **Step 3: Run them.** `UNIT confirm-bill.dto`; `E2E src/modules/bill/bill-replace-bank.int-spec.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** Both ids together are refused before the transaction. The named id goes into `lockForConfirm` without a purchase, and no automatic search runs.
- [ ] **Step 5: Check.** The commands of step 3.
- [ ] **Step 6: Commit** `feat(bill): let the user say which bank expense a photo replaces (HAN-83)`

---

### Task 5: Remembering the refusal

**Files:**
- Modify: `src/modules/bill/bill-duplicates.service.ts`, `bill.controller.ts`; the calls in `bill-duplicates.int-spec.ts`, `bill.controller.spec.ts`, `src/modules/bank-import/bank-import-confirm.int-spec.ts`
- Test: `src/modules/bill/bill-replace-bank.int-spec.ts`, `bill.controller.spec.ts`

**Interfaces:**
- Consumes: `dismissPairs`.
- Produces: `unmarkDuplicate(id: string, householdId: string, userId: string): Promise<void>`

- [ ] **Step 1: Write the failing tests:**

| Test | Assertion |
|---|---|
| `remembers the refusal` | unmark of the bank expense: both `confirmed`, one dismissal by the caller; the pair is in neither side's `possible_duplicates` nor in `suggestions`; `replaced_bill` and `bank_transaction` of the photo are `null`; the expense shows its operation |
| `keeps the other pairs` | a draft photo of the next day (not a look-alike of the first one) still lists the expense, and confirming it replaces it |
| `remembers a mark made by hand` | `markDuplicate` of the expense with the photo, then unmark: one dismissal |
| `remembers nothing else` (`it.each`) | a photo that is a duplicate of a bank expense, two photos, a bank expense under a manual bill: no dismissal |
| `is safe to repeat` | the second unmark is 400, still one dismissal |
| `with a delete of the photo at the same time` | in both orders no deadlock error reaches the caller, the expense is `confirmed` |

- [ ] **Step 2: Run them.** `E2E src/modules/bill/bill-replace-bank.int-spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Lock the original, then the bill, in one statement ordered by `duplicate_of_id is not null, id`, as `lockLinked` in `bank-unlink.service.ts`; read the bill after it. Dismiss when the bill's source is `bank` and the original's is `photo`. `withRetries` with a fork per attempt.
- [ ] **Step 4: Check.** The command of step 2, `UNIT bill.controller`, `E2E src/modules/bill/bill-duplicates.int-spec.ts src/modules/bank-import/bank-import-confirm.int-spec.ts`.
- [ ] **Step 5: Commit** `feat(bill): remember that a photo and a bank expense are two purchases (HAN-83)`

---

### Task 6: Over HTTP and docs

**Files:**
- Modify: `src/modules/bill/dto/api-responses.decorator.ts`, `dto/bill-detail-response.dto.ts`, `dto/parsed-bill-response.dto.ts`, `dto/bill-duplicates.dto.ts`, `bill.controller.ts`, `README.md`
- Test: `test/photo-replaces-bank.e2e-spec.ts` (new)

- [ ] **Step 1: Write the e2e tests** (import and row through `BankImportsClient`, confirmed over HTTP; the draft inserted by SQL with `source: photo`):

| Test | Assertion |
|---|---|
| `counts a purchase once` | import, photo: the dashboard is 55.69 before and after; the list has one bill; `replaced_bill.id` is the bank bill; the budget revision grew |
| `gives everything back` | unmark: the dashboard has both, `duplicate-suggestions` is empty; in a second case the photo is deleted: the bank bill is counted again; the same statement uploaded again is `already_imported` in both |
| `works for the photos of a batch` | two drafts of one `bill_batches` record, two different purchases, both confirmed: each replaced its expense, the batch items are `confirmed` |
| `only suggests a manual bill` | import, `POST bills`: both counted, the pair is suggested |
| `takes the named expense` | another shop with `replaces_bill_id`: replaced; with both ids: 400 |
| `keeps the budgets apart` | a stranger's expense id: 404; a stranger confirming: 403 |
| `documents the fields` | Swagger: `replaces_bill_id` not required, `replaced_bill` nullable, `source`, `reasons` |

- [ ] **Step 2: Run them.** `E2E test/photo-replaces-bank.e2e-spec.ts`. Expected: only `documents the fields` may fail. Any other failure is a bug of an earlier task: fix it there, with a test at that level.
- [ ] **Step 3: Document.** Swagger: confirm (what is replaced without a word, the two id fields, 400 and 404), unmark (what it remembers), `match` and `possible_duplicates` (a bank pair may be days apart, have a fee or a tip). `README.md`, after the paragraph on `unlink-bank-transaction`: a photo confirmed after the import, when it replaces the bank expense, `replaces_bill_id` against `duplicate_of_id`, `replaced_bill`, how to undo; in the `BankTransaction` paragraph, that `linked: false` on a photo bill means a replaced expense.
- [ ] **Step 4: Check.** The command of step 2, `E2E test/bank-import-confirm.e2e-spec.ts test/bill-bank-transaction.e2e-spec.ts test/bank-unlink.e2e-spec.ts test/bill-batch.e2e-spec.ts test/budget-revision.e2e-spec.ts`; ESLint on every changed file.
- [ ] **Step 5: Commit** `docs(bill): describe how a photo replaces a bank expense (HAN-83)`, then `docker stop han83_postgres`.
