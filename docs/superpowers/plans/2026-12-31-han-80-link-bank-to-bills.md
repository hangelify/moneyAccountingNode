# HAN-80 + HAN-288 Link Bank Operations to Bills Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task, test-driven. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The preview of a bank statement shows which purchases are bills already, confirming links them instead of counting them twice, and a wrong link can be undone.

**Architecture:** The bill module reads the household's free bills with one query and a pure function pairs them with the statement's purchases; the preview and the confirmation both call it, so nothing is stored. `planConfirm` stays the pure place that decides what each row becomes; the confirm service locks the bills first and writes links, refusals, names and main bills after. Unlinking is a small service and controller in the bank-import module, which writes the new bill through `BankBillService`.

**Tech Stack:** NestJS 12, MikroORM 7, PostgreSQL 16, class-validator, Jest.

**Spec:** `docs/superpowers/specs/2026-12-31-han-80-link-bank-to-bills-design.md`.

## Global Constraints

- No migration, no entity change. The row status stays `new` until the import is confirmed.
- The preview makes at most one extra query whatever the number of rows, none without `new` rows.
- At most `200_000` pairs of a row and a bill are looked at; names are read up to 255 characters.
- Another household's statement: `account_mask` and `raw_merchant` stay hidden in the bill's household; its id and name go only to a member of it, and the query itself hides them.
- Tips: at most 15%, on the day of the operation, in the same shop, counted from the purchase sum, always doubtful.
- A linked bill changes only in `updated_at`.
- Lock order: household, import, bills by id, categories and groups, market names, rows.
- The bank's text may name a person: it never gets into an error or a log.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, arch, jscpd, knip, Squawk or tsconfig settings or baselines. Another module is imported only through its `index.ts`.
- **Checks to run:** `npm run type-check`, `npx eslint --max-warnings 0 <changed files>`, and the tests of what changed, by path (e2e files included). Never the whole `npm run verify`, a full unit or e2e suite, or `npm run build`: GitHub CI runs them.
- Commits carry the configured git identity only: no `Co-Authored-By`, no «Generated with», no mention of Claude or AI authorship. Do not push.

## Test Environment

Node 24 (`nvm use 24`), then `npm ci` if there is no `node_modules`. Port 5432 belongs to another project: never stop, change or connect to it. Start an own server:

```bash
docker run -d --rm --name han80_postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55480:5432 postgres:16-alpine
```

Below, `E2E` stands for this prefix, always followed by file paths. It runs `*.int-spec.ts` files too:

```bash
DB_HOST=127.0.0.1 DB_PORT=55480 DB_USER=postgres DB_PASSWORD=postgres E2E_DB_NAME=accounting_han80_e2e E2E_REDIS_DB=14 npm run test:e2e --
```

`UNIT` stands for `npm test --`. «Check» at the end of a task means: the tests named there, type-check, ESLint on the changed files, all green. When finished: `docker stop han80_postgres`, and no other container.

## Review Focus

1. **Two equal purchases and one bill, the first one refused:** the bill goes to the second one, exactly one purchase stays separate. Pinned in Tasks 1 and 3.
2. **The bill is deleted, marked a duplicate or linked by another statement while the import is being confirmed:** no lost bill and no second operation on it. Pinned in Task 3.
3. **The operation is on a duplicate of the bill the user sees:** such a bill is not offered, and unlinking works from it. Pinned in Tasks 2 and 6.
4. **One name linked to bills of two shops, or next to a `shops` entry:** one shop remembers it, no twin shop appears. Pinned in Task 4.
5. **Unlink is sent twice at once, or for a bill moved to another budget whose statement the user cannot open:** one new expense, in the bill's budget. Pinned in Task 6.

## Files

| File | Responsibility |
|---|---|
| `src/modules/bill/bank-bill-match.ts` | rates one pair; which sums of an operation count |
| `src/modules/bill/bank-bill-assign.ts` (new) | gives each operation at most one bill; pure |
| `src/modules/bill/bank-link.service.ts` (new) | reads and locks free bills, writes links and refused pairs |
| `src/modules/bank-import/confirm-plan.ts` | what each row becomes, links included |
| `src/modules/bank-import/link-names.ts` (new) | which names explicit links leave behind; pure |
| `src/modules/bank-import/bank-unlink.service.ts`, `.controller.ts` (new) | the unlink request |

---

### Task 1: Pairing operations with bills

**Files:**
- Create: `src/modules/bill/bank-bill-assign.ts`
- Modify: `src/modules/bill/bank-bill-match.ts`
- Test: `src/modules/bill/bank-bill-assign.spec.ts` (new), `src/modules/bill/bank-bill-match.spec.ts`

**Interfaces:**
- Produces:

```ts
// bank-bill-match.ts
/** What a bill made from the operation costs, without the sign: the purchase sum in another currency, else the debited one. */
export function billedSum(charge: Pick<BankCharge, 'amount' | 'currency' | 'original_amount' | 'original_currency'>): { amount: number; currency: Currency }
export type MatchReason = AmountReason | MarketReason

// bank-bill-assign.ts
export interface ChargeToMatch extends BankCharge { id: string }
export interface CandidateBill extends BillToMatch { id: string; source: BillSource; created_by_name: string | null }
export interface BankMatch { bill: CandidateBill; level: 'strong' | 'weak'; reasons: MatchReason[] }
/** The bill of each charge, by the charge's id; `charges` are in the order of the statement. */
export function assignBills(charges: ChargeToMatch[], bills: CandidateBill[], maxPairs = 200_000): Map<string, BankMatch>
```

- [ ] **Step 1: Write the failing match cases** in the `sums` table of `bank-bill-match.spec.ts`. The charge is `amount: '-5005.00'`, `original_amount: '-5000.00'`, both MDL.

| Bill | Expected |
|---|---|
| 5000 MDL | strong, `['same_amount', 'same_market']` |
| 5005 MDL | the same |
| 5002 MDL | none |
| 4500 MDL | weak, `amount_above_bill` |
| 4350 MDL (15.06% below 5005, 14.94% below 5000) | weak: tips count from 5000 |
| 4347 MDL (over 15% of 5000) | none |

`billedSum`: 5005 MDL for that charge; 40.7 EUR for `inEur`; the amount without an original.

- [ ] **Step 2: Write the failing tests of `assignBills`.** One shop and day unless said otherwise.

| Test | Assertion |
|---|---|
| `gives a bill to one charge` | two equal charges, one bill: the first in the statement has it, the second is absent |
| `gives each charge its own bill` | two charges, two bills: both strong, different ids |
| `puts a sure match first` | a weak charge above a strong one, one bill: the strong one has it |
| `puts an equal sum before a tip` | two doubtful charges on a bill of 100, −110 in the same shop above −100 in another: −100 has it |
| `prefers the nearest day` | bills one and zero days away: the same day; two bills of one day: the smaller id |
| `falls back to the next bill` | the preferred bill goes to a better charge: the other one is taken |
| `knows a shop by its market` | equal `market_id`, different names: strong |
| `leaves a bank bill out` | `source: 'bank'`: empty |
| `finds a bill of the debited sum`, `… of the purchase abroad` | 5005 MDL; 40.70 EUR, while 831.16 MDL is absent |
| `reads long names in part` | a market name of 100 000 characters: no error |
| `stops at the limit` | `maxPairs: 1`, two charges with a bill each: only the first has one |
| `stays fast on equal rows` | 3000 equal charges and 3000 equal bills: `maxPairs` holds, the result has no bill twice |

- [ ] **Step 3: Run them.** `UNIT bank-bill`. Expected: FAIL.
- [ ] **Step 4: Implement.** `compareAmounts` compares with both sums when the currencies are equal, tips with the purchase sum only. `assignBills`: index the bills by `currency|cents` and by `currency|day`; for a charge look up its sums in the first index and the same-day bills from `charged / 1.15` up in the second; each pair looked at counts towards `maxPairs`, whatever its rating. Clean each name once and pass the cleaned key on: `matchBankToBill` keeps its signature for one pair, and both use one inner function. Sort all pairs by the spec's order, then take them greedily.
- [ ] **Step 5: Check.** `UNIT bank-bill`.
- [ ] **Step 6: Commit** `feat(bill): pair bank operations with bills, one bill each (HAN-80)`

---

### Task 2: Candidates in the preview

**Files:**
- Create: `src/modules/bill/bank-link.service.ts`, `src/modules/bank-import/bill-charges.ts`
- Modify: `src/modules/bill/bill.module.ts`, `src/modules/bill/index.ts`, `src/modules/bank-import/bank-import-preview.ts`, `bank-import-preview.service.ts`, `dto/bank-import-preview.dto.ts`; constructors in `bank-import-categorize.int-spec.ts`, `bank-import-upload.int-spec.ts`
- Test: `src/modules/bill/bank-link.int-spec.ts` (new), `src/modules/bank-import/bank-import-preview.spec.ts`, `test/bank-import-preview.e2e-spec.ts`

**Interfaces:**
- Consumes: `assignBills`, `ChargeToMatch`, `CandidateBill`, `BankMatch`.
- Produces:

```ts
// bank-link.service.ts, provided and exported by BillModule
export class BankLinkService {
  /** Pairs with the household's free photo and manual bills. One query, none without charges. */
  findMatches(em: EntityManager, householdId: string, charges: ChargeToMatch[]): Promise<Map<string, BankMatch>>
}
// bill-charges.ts
/** The new purchases as they are compared, in the order of `rows`. */
export function chargesOf(rows: BankTransaction[], shops: KnownShops): ChargeToMatch[]
// bank-import-preview.ts: a fourth parameter
toPreviewGroups(rows, shops, refs, matches: Map<string, BankMatch>)
// bank-import-preview.dto.ts; PossibleDuplicateDto is exported by the bill barrel
export class CandidateBillDto extends OmitType(PossibleDuplicateDto, ['match']) { source!: BillSource; reasons!: MatchReason[] }
candidate_bill!: CandidateBillDto | null   // PreviewRowDto
// BankImportPreviewService: a third constructor parameter `links: BankLinkService`
```

- [ ] **Step 1: Write the failing int tests** of `findMatches`:

| Test | Assertion |
|---|---|
| `finds photo and manual bills` | both, with `created_by_name` and the market's name, else `market_name_raw` |
| `leaves out a bill that is not free` (`it.each`) | deleted, draft, failed, duplicate, another household's, `source: bank`; with a `created` or `linked` operation; with one on its live duplicate; with an operation of another household's statement |
| `takes a bill whose operation was let go` | the operation is `skipped_by_user`, or its duplicate is deleted: found |
| `reads the days a match may have` | a bill one day before the earliest operation and one after the latest booking: found; two days: not |
| `asks once for any number of charges` | spy of `execute`: 1 call for 1 and for 50 charges, 0 for none |

- [ ] **Step 2: Write the failing unit tests of the groups:** a strong match puts the row in `linked`, a weak one in `maybe_linked`, the sums of all three groups follow; `candidate_bill` has exactly the eight fields of the spec; the row's `category` is as without a match; an `already_imported` row has `candidate_bill: null`.
- [ ] **Step 3: Write the failing e2e tests**, `describe('bills of the household (HAN-80)')`: a sure one, a doubtful one and none in one statement, with `counts.new` 3 and the rows' status `new` in the database; two equal rows and one bill: one in `linked`, one in `new`; `unknown_shops` and `unasked_shops` are the same with and without the bill; 1 and 20 new rows read with the same number of queries; Swagger has `CandidateBillDto`, nullable.
- [ ] **Step 4: Run them.** `UNIT bank-import-preview`; `E2E src/modules/bill/bank-link.int-spec.ts test/bank-import-preview.e2e-spec.ts`. Expected: FAIL.
- [ ] **Step 5: Implement.** The query's range is the earliest operation minus 1 day to the latest booking (else operation) plus 1; its «not free» condition is one SQL constant, which Task 3 uses too. `GROUP_OF` stays for the other statuses. Drop «Empty for now» and «Always null for now» from the DTO.
- [ ] **Step 6: Check.** The commands of step 4, `E2E src/modules/bank-import/bank-import-categorize.int-spec.ts src/modules/bank-import/bank-import-upload.int-spec.ts test/bank-import-upload.e2e-spec.ts`.
- [ ] **Step 7: Commit** `feat(bank-import): show the bills a statement matches in the preview (HAN-80)`

---

### Task 3: Linking at confirmation

**Files:**
- Modify: `dto/confirm-bank-import.dto.ts`, `confirm-plan.ts`, `bank-import-confirm.service.ts` (all in `src/modules/bank-import/`), `src/modules/bill/bank-link.service.ts`; constructors in `bank-import-categorize.int-spec.ts`
- Test: `dto/confirm-bank-import.dto.spec.ts`, `confirm-plan.spec.ts`, `bank-import-confirm.int-spec.ts`, `test/bank-import-confirm.e2e-spec.ts`

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces:

```ts
// confirm-bank-import.dto.ts
ImportAction.LINK = 'link'
bill_id?: string;   // ImportDecisionDto

// BankLinkService
/** Locks, by id, the household's bills that may match `charges` and those of `billIds`, and returns the ones that are free. */
lockFree(em: EntityManager, householdId: string, charges: ChargeToMatch[], billIds: string[]): Promise<CandidateBill[]>
/** Writes the bills their rows were linked to, which raises the budget's revision. */
touch(em: EntityManager, billIds: string[]): Promise<void>

// confirm-plan.ts
export interface PlannedLink { row: BankTransaction; billId: string; /** Of the decision; null for a link by default. */ index: number | null }
ConfirmPlan.links: PlannedLink[]
export function planConfirm(args: {
  rows: BankTransaction[]; before: Map<string, BankTransactionStatus>; spent: Set<string>;
  decisions: ImportDecisionDto[]; charges: ChargeToMatch[]; bills: CandidateBill[];
}): ConfirmPlan
// BankImportConfirmService: a fifth constructor parameter `links: BankLinkService`
```

- [ ] **Step 1: Write the failing DTO tests:** `link` with a `bill_id` is accepted, `link` alone too (the plan reports it); `bill_id: 'x'` is `bill_id.isUuid`. The case `the action link` leaves the refused table.
- [ ] **Step 2: Write the failing unit tests of `planConfirm`:**

| Test | Assertion |
|---|---|
| `links a sure row by default` | `links` has it with `index: null`, `expenses` does not |
| `makes a bill of a doubtful row` | in `expenses` |
| `links by a decision` | a doubtful bill, and a bill with another sum and day |
| `gives a bill to its explicit link first` | row 1 sure of B, row 2 links B: row 2 has it, row 1 takes its next bill, else becomes an expense |
| `passes a refused bill on` | two equal rows, one bill, `create` on the first: the second is linked; the same for `skip` |
| `leaves a row found again alone` | `already_imported` after the second search with `link`: neither link nor error, and its bill can go to another row |
| `refuses a link` (`it.each`) | no `bill_id`; a bill not in `bills`; a second link to one bill (`index` of the second); a row that was `skipped` or `already_imported` (`action`); `category_id`, `sub_category_id`, `group_id`, `split`, `no_category: true`, `name` (that field) |
| `refuses bill_id with another action` | `create`, `skip`, `restore`: `bill_id` |

- [ ] **Step 3: Write the failing int tests**, `describe('links (HAN-288)')`:

| Test | Assertion |
|---|---|
| `links a sure row` | status `linked`, `bill_id`, `counts.linked` 1; no new bill, market, category rule; of the bill's columns and lines only `updated_at` differs; the household's revision grew by 1 |
| `links nothing doubtful by itself` | a bill of another shop: `created`, two bills |
| `reports every bad link` | a deleted, a duplicate, a draft, a foreign and a taken bill: 400, `everything()` unchanged |
| `links an edited bill` | the amount changed after the preview: explicit link works, a link by default makes a bill |
| `waits for a delete of the bill` | `inTheWayOf` a delete: by default a new bill, with `link` a 400 |
| `waits for a mark as a duplicate` | the same two outcomes |
| `gives a bill to one of two statements` | two imports with different operations confirmed at once: one `linked`, one `created` |
| `changes nothing on a repeat` | the same answer, `everything()` unchanged |
| `lets the operation go with its bill` | the linked bill is deleted: `skipped_by_user`, `bill_id` null |

- [ ] **Step 4: Change and add e2e tests.** `offers the photo of the same purchase as a duplicate` now confirms with `create`. New: `counts a purchase with a receipt once (HAN-288)`: preview has it in `linked`, confirm without decisions, the dashboard total is 55.69, `GET /bills/:id` of the photo has `bank_transaction`, the budget revision grew, a second statement with the same row shows it in `already_imported`.
- [ ] **Step 5: Run them.** `UNIT confirm-plan confirm-bank-import.dto`; `E2E src/modules/bank-import/bank-import-confirm.int-spec.ts test/bank-import-confirm.e2e-spec.ts`. Expected: FAIL.
- [ ] **Step 6: Implement.** In `attempt`, after `markAlreadyImported`: `findByNames` for the shops (before any name of this request is written, so that a `shops` entry never makes a doubtful pair sure), `chargesOf`, `lockFree`, `planConfirm`. `lockFree` is two statements: `select … order by id for update`, then the read with the «not free» condition, because the locking statement does not see what it waited for. `planConfirm` checks the decisions first, then calls `assignBills` with the undecided charges and the bills no explicit link took; strong pairs become links. Writing: `row.status = LINKED`, `row.bill = tx.getReference(Bill, billId)`, `duplicate_of = null`, `touch` once for all. Linked rows go into `billed` of `planShopChoices`. `toExpense` uses `billedSum`.
- [ ] **Step 7: Check.** The commands of step 5, `E2E src/modules/bank-import/bank-import-categorize.int-spec.ts test/bank-bill-delete.e2e-spec.ts test/budget-revision.e2e-spec.ts`.
- [ ] **Step 8: Commit** `feat(bank-import): link statement rows to bills when confirming (HAN-288)`

---

### Task 4: Refusals and names

**Files:**
- Create: `src/modules/bank-import/link-names.ts`
- Modify: `src/modules/market/market-names.ts`, `src/modules/market/market.service.ts`, `src/modules/bill/bill-duplicates.service.ts`, `src/modules/bill/bank-link.service.ts`, `src/modules/bank-import/confirm-plan.ts`, `bank-import-confirm.service.ts`, `dto/confirm-bank-import.dto.ts`
- Test: `src/modules/bank-import/link-names.spec.ts` (new), `confirm-plan.spec.ts`, `bank-import-confirm.int-spec.ts`, `src/modules/market/market-names.int-spec.ts`

**Interfaces:**
- Consumes: `PlannedLink`, `CandidateBill.market_id`, `shopKey`, `NameLink`.
- Produces:

```ts
// confirm-bank-import.dto.ts
refused_bill_id?: string;
// confirm-plan.ts: planConfirm takes `refusable: Set<string>`, the ids of `refused_bill_id` that are bills of the household, deleted ones too
ConfirmPlan.expenses: { row; expense; refusedBillId?: string }[]
// BankLinkService
/** Which of these are bills of the household, by id; true for a live one. */
ofHousehold(em: EntityManager, householdId: string, billIds: string[]): Promise<Map<string, boolean>>
/** Keeps the bills of each pair apart, in the caller's transaction. Idempotent. */
refuse(em: EntityManager, by: { householdId: string; userId: string }, pairs: [string, string][]): Promise<void>
// link-names.ts
export function planLinkNames(args: {
  links: PlannedLink[]; bills: CandidateBill[]; shops: KnownShops;
  /** Keys of the shops that have an entry in `shops`. */ chosen: Set<string>;
  /** Which of the bills' markets are live. */ live: Set<string>;
}): { record: NameLink[]; move: NameLink[] }
// MarketService
/** Makes these names, with all names of their keys, lead to other live markets; needs `lockNames`. */
moveNames(em: EntityManager, householdId: string, links: NameLink[]): Promise<void>
```

- [ ] **Step 1: Write the failing tests of `moveNames`** in `market-names.int-spec.ts`: `LINELA SRL` of the market `Linela` moves to `Linella`, and `LINELA 5` then leads there too; every name of the key moves, other names of `Linela` stay; bills of `Linela` are untouched; a text equal to the market's own name (`LINELA`) still leads to `Linela`; a name nobody recorded is recorded; `[]` makes no query; 1 and 20 names make the same number.
- [ ] **Step 2: Write the failing unit tests of `planLinkNames`:** an unknown name is in `record`, one of another market in `move`, one of the bill's market in neither; a link with `index: null`, a bill without a market or with a deleted one, a shop in `chosen` give nothing; two links of one shop to two markets: the later operation, on one day the lower row.
- [ ] **Step 3: Write the failing plan tests:** `refused_bill_id` goes with its expense; with `skip`, `restore`, `link` it is an error on that field; an id not in `refusable` too.
- [ ] **Step 4: Write the failing int tests:**

| Test | Assertion |
|---|---|
| `remembers a refused bill` | `create` with `refused_bill_id`: one dismissal of the new bill and that one; `BillDuplicatesService.suggestions` has no such pair; without the field it has |
| `ignores a refused bill deleted meanwhile` | confirmed, no dismissal |
| `refuses a foreign bill to refuse` | 400 `refused_bill_id`, `everything()` unchanged |
| `remembers the shop of an explicit link` | `NEA ODOS AE` linked to a bill of `Casa`, a second undecided row of the name: its bill is in `Casa`, no new market; the next statement's `NEA ODOS 7` leads to `Casa` |
| `remembers nothing for a link by default` | `market_names` unchanged |
| `moves a name for the next statements` | the name leads to `Old`: the other row of this statement gets a bill in `Old`, older bills stay there, the next statement leads to `Casa` |
| `lets a shops entry win` | the entry's market has the name |
| `takes no names lock without a need` | only links by default: `lockNames` is not called |

- [ ] **Step 5: Run them.** `UNIT link-names confirm-plan`; `E2E src/modules/market/market-names.int-spec.ts src/modules/bank-import/bank-import-confirm.int-spec.ts`. Expected: FAIL.
- [ ] **Step 6: Implement.** `record` goes into the same `linkNames` call as the `shops` links, before `bills.create`; `move` runs after it. `moveNames` updates rows by `key` or `lower(name)` in one statement, then calls `recordNames`. `BillDuplicatesService.dismiss` keeps its checks and shares the insert with `refuse`, which passes `em.getTransactionContext()`.
- [ ] **Step 7: Check.** The commands of step 5, `UNIT shop-choices bill-duplicates`, `E2E src/modules/bill/bill-duplicates.int-spec.ts src/modules/market/market-names-rebuild.int-spec.ts`.
- [ ] **Step 8: Commit** `feat(bank-import): remember refused bills and the shop of a linked one (HAN-288)`

---

### Task 5: Choosing the main expense

**Files:**
- Modify: `dto/confirm-bank-import.dto.ts`, `confirm-plan.ts`, `bank-import-confirm.service.ts` (in `src/modules/bank-import/`), `src/modules/bill/bank-bill.service.ts`, `src/modules/bill/bank-link.service.ts`
- Test: `dto/confirm-bank-import.dto.spec.ts`, `confirm-plan.spec.ts`, `bank-import-confirm.int-spec.ts`

**Interfaces:**
- Produces:

```ts
// confirm-bank-import.dto.ts
export enum LinkMain { BILL = 'bill', BANK = 'bank' }
main?: LinkMain;   // no field is BILL
// confirm-plan.ts
ConfirmPlan.expenses: { row; expense; refusedBillId?: string; /** The bill that becomes the duplicate of the new one. */ replacedBillId?: string }[]
PlannedLink.main: LinkMain   // links with BANK are in `links` for their names and in `expenses` for their bill
// BankExpense: the live market of the bill, over the one the name leads to
market_id?: string;
// BankLinkService
/** Makes each bill a duplicate of the bank bill made from its operation. */
replace(em: EntityManager, householdId: string, pairs: { billId: string; bankBillId: string }[]): Promise<void>
```

- [ ] **Step 1: Write the failing DTO and plan tests:** `main: 'x'` is `main.isEnum`; `main` with another action is an error on `main`; `main: bank` takes `category_id`, `group_id`, `split`, `no_category`, but not `name`; its expense has the sum 5005 for a purchase of 5000; its bill cannot go to another row.
- [ ] **Step 2: Write the failing int tests:**

| Test | Assertion |
|---|---|
| `makes the bank expense the main one` | receipt 5000, debited 5005: a bank bill of 5005 `confirmed`, the receipt `duplicate` of it with its sum and lines unchanged; the row is `created` with the bank bill; the dashboard counts 5005 |
| `does the same for tips` | receipt 500, debited 550 |
| `takes the category of the request` | `split` summing to 5005; without one the category the preview showed |
| `puts the bank expense in the shop of the bill` | the name leads to `Old`: the bill is in `Casa`, its category is the one of `Old` |
| `takes the bill's own duplicates along` | they point at the bank bill |
| `is undone by unmark-duplicate` | both bills are `confirmed` |

- [ ] **Step 3: Run them.** `UNIT confirm-plan confirm-bank-import.dto`; `E2E src/modules/bank-import/bank-import-confirm.int-spec.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** `replace` calls `linkAsDuplicate` per pair after `bills.create`, then flushes. Only rows with `main: bill` get `LINKED` and `touch`. `market_id` is set only when `holdLive` found it.
- [ ] **Step 5: Check.** The commands of step 3, `E2E src/modules/bill/bank-bill.int-spec.ts src/modules/bill/bill-duplicates.int-spec.ts`.
- [ ] **Step 6: Commit** `feat(bank-import): let the user make the bank expense the main one (HAN-288)`

---

### Task 6: Unlinking

**Files:**
- Create: `src/modules/bank-import/bank-unlink.service.ts`, `src/modules/bank-import/bank-unlink.controller.ts`, `src/modules/bank-import/lock-household.ts`
- Modify: `src/modules/bank-import/bank-import.module.ts`, `confirm-plan.ts` (export `toExpense`), `bank-import-confirm.service.ts` (`lockHousehold` moves out), `decorators/api-responses.decorator.ts`, `src/modules/bill/bill-bank-transaction.ts`, `src/modules/bill/dto/bill-bank-transaction.dto.ts`, `src/modules/bill/bill-crud.service.ts`, `src/modules/bill/bill.controller.ts`, `src/modules/household/household-copy.ts` (a comment)
- Test: `src/modules/bank-import/bank-unlink.int-spec.ts` (new), `test/bank-unlink.e2e-spec.ts` (new), `src/modules/bill/bill-bank-transaction.int-spec.ts`, `test/bill-bank-transaction.e2e-spec.ts`

**Interfaces:**
- Consumes: `toExpense(row, null)`, `BankBillService.check`, `create`, `saveRates`, `BankLinkService.touch`, `refuse`, `BillCrudService.getBill`.
- Produces:

```ts
// BankUnlinkService
/** Makes the operation linked to the bill, or to its live duplicate, a bank expense of its own. */
unlink(args: { householdId: string; userId: string; billId: string }): Promise<void>
// BankUnlinkController: POST households/:hid/bills/:id/unlink-bank-transaction, 200 BillDetailResponseDto
// BillBankTransactionDto
/** Whether the operation was linked to a bill that existed before. */
linked!: boolean;
/** The budget of the statement when it is not the bill's; both null for a user who is not a member of it, or when it is deleted. */
other_household!: { id: string | null; name: string | null } | null;
// readBillBankTransaction: a fourth parameter; without a reader the id and the name are null
readBillBankTransaction(conn, householdId, billId, readerId?: string)
// BillCrudService
getBill(id: string, householdId: string, readerId?: string)
updateBill(id: string, householdId: string, dto: UpdateBillDto, readerId?: string)
```

- [ ] **Step 1: Write the failing int tests:**

| Test | Assertion |
|---|---|
| `makes a separate bank expense` | a new `bank` bill, `confirmed`, 55.69, author is the caller; the row is `created` with it; the old bill differs only in `updated_at`; the revision grew by 1 |
| `bills the debited sum` | 5005 for a purchase of 5000; 40.70 EUR abroad |
| `keeps the pair apart` | one dismissal; no suggestion |
| `works from the bill that shows the operation` | it is on a duplicate D of M: unlinking M frees it, D stays a duplicate, dismissals with both |
| `takes the category the shop remembers now` | the rule, else the row's suggestion, else none |
| `works after the bank text is cleared` | after `RetentionService` cleared it: the shop is found by the kept name |
| `keeps the name remembered` | an explicit link moved it: the new expense is in the shop of the bill |
| `refuses without a link` (`it.each`) | no operation; a bank bill's own `created` one; one on a bank duplicate; a repeat: 400, `everything()` unchanged |
| `does not find a bill` | a random id, a deleted one, another household's: 404 |
| `unlinks once when asked twice at once` | one new bill, one 400 |
| `waits for a delete of the bill` | 404, no new bill |

In `describe('a bill moved to another budget')`: the statement is of `A`, the bill was moved to `B` by `BillMoveService`.

| Test | Assertion |
|---|---|
| `makes the expense in the budget of the bill` | the new bill, its shop and the dismissal are in `B`; the row stays in `A`'s import, `created`, with the new bill; `A` has no new bill or shop |
| `takes the category from the budget of the bill` | the rule of the shop in `B`; without one the line has none, though the row has a suggestion of `A` |
| `raises the revision of that budget only` | `B` grew by 1, `A` did not change |
| `works without access to the statement's budget` (`it.each`) | the caller is not a member of `A`; `A` is deleted |
| `hides the account` | `bank_transaction` of the new bill in `B` has no `account_mask` and `raw_merchant` |
| `keeps the operation spent in its budget` | the same row in a new statement of `A` becomes `already_imported`; after the new bill is deleted the row is `skipped_by_user` |
| `does not wait for an upload in the statement's budget` | another transaction holds a key share lock on the row: unlink finishes |

In `bill-bank-transaction.int-spec.ts`: `linked` is `true` for `linked`, `false` for `created`, also through a duplicate and in another budget. `other_household` is `null` in the same budget; `{ id, name }` for a member of the statement's budget; `{ id: null, name: null }` for another user, for a deleted budget and without a reader; the account and the text stay hidden from the member too.

- [ ] **Step 2: Write the failing e2e tests:** link by confirming, unlink: 200, the answer has `bank_transaction: null`, the list has two bills, a second request is 400; any member may, a stranger and a member of a deleted budget get 403, a bad uuid 400, no token 401; a moved bill shows `other_household` with the name in the answers of `GET`, `PUT` and `unmark-duplicate`, and to a user who is only in the new budget without it; Swagger documents the route, `linked` and `other_household`.
- [ ] **Step 3: Run them.** `E2E src/modules/bank-import/bank-unlink.int-spec.ts test/bank-unlink.e2e-spec.ts src/modules/bill/bill-bank-transaction.int-spec.ts test/bill-bank-transaction.e2e-spec.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** In one transaction on a fork: `lockHousehold`; lock the bill and its live duplicates by id, 404 without the bill; the first `linked` row of these bills, own first, by the order of `readBillBankTransaction`, `for no key update` and without a filter by household; 400 without one; `toExpense` without the row's suggestion when the row is of another household; `check` and `create` in the bill's household with one expense without a decision; the row's `status`, `bill`; `touch`; `refuse` with the holder and, when that is a duplicate, its original. A database error is logged by `errorLabel` and answered as in confirm, without its message. Rates are saved after the commit, unawaited. `other_household` comes from the query of `readBillBankTransaction`: a left join to the live household in which the reader is a member. The controllers pass the user's id to `getBill` and `updateBill`; `createBill` and `confirmBill` have it. The comment on the copied categories in `household-copy.ts` says «only while an import is pending»: unlinking reads them too, so correct it; a copy still leaves them out.
- [ ] **Step 5: Check.** The commands of step 3, `E2E src/modules/bank-import/bank-import-confirm.int-spec.ts test/uuid-params.e2e-spec.ts test/household-isolation.e2e-spec.ts src/modules/bill/bill-move.int-spec.ts`, `UNIT bill-crud bill.controller`.
- [ ] **Step 6: Commit** `feat(bank-import): undo a link of an operation to a bill (HAN-288)`

---

### Task 7: Over HTTP and docs

**Files:**
- Modify: `src/modules/bank-import/bank-import.controller.ts`, `decorators/api-responses.decorator.ts`, `README.md`
- Test: `test/bank-import-confirm.e2e-spec.ts`

- [ ] **Step 1: Write the e2e tests:**

| Test | Assertion |
|---|---|
| `recognises the shop of a linked bill in the next statement` | a doubtful row linked by hand; a second statement of the same terminal shows the bill's shop and `unknown_shops: []` |
| `does not offer a refused bill again` | `create` with `refused_bill_id`: `/bills/duplicate-suggestions` is empty; another statement with the row shows it in `already_imported` |
| `makes the bank expense the main one` | 200; the receipt has `duplicate_of`; the dashboard has the debited sum |
| `lists a bad link among the errors` | 400 with `index`, `field: 'bill_id'`; the import is still `pending` |
| `documents links` | Swagger: `link` in `action`; `bill_id`, `main`, `refused_bill_id` not required |

- [ ] **Step 2: Run them.** `E2E test/bank-import-confirm.e2e-spec.ts`. Expected: only `documents links` may fail. Any other failure is a bug of an earlier task: fix it there, with a test at that level.
- [ ] **Step 3: Document.** Swagger of confirm: what happens without a decision to a sure and a doubtful row, `main`, the 400 on `bill_id`. `README.md`: the unlink route in the table of bank imports; in the preview paragraphs, `linked`, `maybe_linked`, `candidate_bill`, which sums are compared, the limit; in the confirm paragraphs, `link`, `main`, `refused_bill_id`, the shop's name and when it does not move; «A name that already leads to another shop is not moved» now speaks of `shops` only; the paragraph about `BankTransaction` says `linked`, `other_household` and unlinking, also of a bill moved to another budget; the `markets:names` section says that a moved name may make it offer a merge.
- [ ] **Step 4: Check.** The command of step 2, `E2E test/bank-import-preview.e2e-spec.ts test/bank-unlink.e2e-spec.ts`; ESLint on every changed file.
- [ ] **Step 5: Commit** `docs(bank-import): describe links to bills and undoing them (HAN-288)`, then `docker stop han80_postgres`.
