# HAN-75 Bank Transaction to Bill Match Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A pure function that tells whether a bank transaction and a bill are the same purchase, how sure that is, and why.

**Architecture:** One new file next to the bill duplicate finder. It picks the charged sum in the currency of the purchase, compares it in cents, compares the shop by id or normalized name, and checks the bill's date against a window. Only two small helpers are shared with `bill-duplicates.ts`, whose behavior does not change.

**Tech Stack:** TypeScript, Jest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-24-han-75-bank-bill-match-design.md`

## Global Constraints

- New files: `src/modules/bill/bank-bill-match.ts` and its `.spec.ts`. The only other change: `cents` and `dayDistance` in `bill-duplicates.ts` become exported.
- No database, module, endpoint or caller (HAN-80 and HAN-83 call it). No import from `src/modules/bank-import`.
- Window: from 1 day before `operation_date` to 1 day after `booking_date` (after `operation_date` when there is none), ends included.
- Tolerance: the bank charged more than the bill, by at most 15% of the bill, on `operation_date` itself, in the same shop.
- `original_amount` with `original_currency` when present, otherwise `amount` with `currency`. No conversion.
- No `eslint-disable`, `@ts-ignore`, `as any`, and no change to lint, knip, jscpd or tsconfig settings.

## Review Focus

1. **15% of a sum with odd cents** (bill 33.33): the limit is 38.32, not a cent more; count in integers.
2. **The bill is in the account's currency while the purchase was in another** (EUR purchase, bill in MDL equal to the charge): `none`, as the spec says.
3. **A blank shop name on either side**: the shop is unknown, and two blanks are not the same shop.
4. **A window across a month's end**: a bill of 31 October fits an operation of 1 November.
5. **A bill with a zero amount**: `none`, never a match by tolerance.

All five are pinned in Task 1.

---

### Task 1: `matchBankToBill`

**Files:**
- Create: `src/modules/bill/bank-bill-match.ts`
- Modify: `src/modules/bill/bill-duplicates.ts` (export `cents` and `dayDistance`)
- Test: `src/modules/bill/bank-bill-match.spec.ts`

**Interfaces:**
- Consumes: `cents(amount: number): number`, `dayDistance(a: string, b: string): number` from `./bill-duplicates`; `normalizeMerchant(raw: string): MerchantName | null` from `src/common/utils/merchant-name.ts`; `Currency`.
- Produces: `matchBankToBill(charge: BankCharge, bill: BillToMatch): BankBillMatch`, with the types exactly as in the spec's «Контракт».

- [ ] **Step 1: Write the failing tests**

Base pair; every row below overrides only what it names:

```ts
const charge: BankCharge = {
  amount: '-100.00',
  currency: Currency.MDL,
  operation_date: '2026-10-03',
  booking_date: '2026-10-05',
  raw_merchant: 'LINELLA 222',
};
const bill: BillToMatch = {
  amount: 100,
  currency: Currency.MDL,
  bill_date: '2026-10-03',
  market_id: null,
  market_name: 'Linella',
};
```

`it.each` over `[name, charge override, bill override, level, reasons]`. Compare `reasons` in this order: sum, then shop.

Dates:

| name | charge | bill | level | reasons |
|---|---|---|---|---|
| exact match | — | — | `strong` | `same_amount, same_market` |
| day before the operation | — | `bill_date 2026-10-02` | `strong` | same |
| two days before | — | `bill_date 2026-10-01` | `none` | — |
| day after booking | — | `bill_date 2026-10-06` | `strong` | same |
| two days after booking | — | `bill_date 2026-10-07` | `none` | — |
| not booked, next day | `booking_date null` | `bill_date 2026-10-04` | `strong` | same |
| not booked, two days later | `booking_date null` | `bill_date 2026-10-05` | `none` | — |
| across a month's end | `operation_date 2026-11-01`, `booking_date 2026-11-02` | `bill_date 2026-10-31` | `strong` | same |

Shops:

| name | charge | bill | level | reasons |
|---|---|---|---|---|
| another shop | — | `market_name 'KFC'` | `weak` | `same_amount, other_market` |
| bill without a shop (a manual expense) | — | `market_name null` | `weak` | `same_amount, unknown_market` |
| both names blank | `raw_merchant ' '` | `market_name ' '` | `weak` | `same_amount, unknown_market` |
| same market id, other name | `market_id 'm1'` | `market_id 'm1'`, `market_name 'KFC'` | `strong` | `same_amount, same_market` |
| other market id, same name | `market_id 'm1'` | `market_id 'm2'` | `strong` | `same_amount, same_market` |
| other market id, no name | `market_id 'm1'` | `market_id 'm2'`, `market_name null` | `weak` | `same_amount, unknown_market` |

Sums:

| name | charge | bill | level | reasons |
|---|---|---|---|---|
| tip of exactly 15% | `amount '-115.00'` | — | `weak` | `amount_above_bill, same_market` |
| a cent over 15% | `amount '-115.01'` | — | `none` | — |
| 15% of odd cents | `amount '-38.32'` | `amount 33.33` | `weak` | `amount_above_bill, same_market` |
| a cent over 15% of odd cents | `amount '-38.33'` | `amount 33.33` | `none` | — |
| tip, bill of the next day | `amount '-110.00'` | `bill_date 2026-10-04` | `none` | — |
| tip, another shop | `amount '-110.00'` | `market_name 'KFC'` | `none` | — |
| tip, unknown shop | `amount '-110.00'` | `market_name null` | `none` | — |
| charged a cent less | `amount '-99.99'` | — | `none` | — |
| zero bill | — | `amount 0` | `none` | — |
| money received | `amount '100.00'` | — | `none` | — |

Currencies:

| name | charge | bill | level | reasons |
|---|---|---|---|---|
| EUR purchase, EUR bill | `amount '-831.16'`, `original_amount '-40.70'`, `original_currency EUR` | `amount 40.7`, `currency EUR` | `strong` | `same_amount, same_market` |
| EUR purchase, bill of the charged MDL | the same | `amount 831.16` | `none` | — |
| another currency | — | `currency EUR` | `none` | — |
| bill without a currency | — | `currency null` | `none` | — |

Separate tests:

- `day_distance` is 0 for the base pair, 3 for `bill_date 2026-10-06`, 1 for `2026-10-02`, and 2 for `2026-10-01` although the level is `none`.
- Two equal charges against one bill are both `strong`: choosing one is the caller's job (HAN-80).

- [ ] **Step 2: Run the tests to see them fail**

Run: `npm test -- src/modules/bill/bank-bill-match.spec.ts`
Expected: FAIL, `Cannot find module './bank-bill-match'`.

- [ ] **Step 3: Implement**

- Export `cents` and `dayDistance` from `bill-duplicates.ts`; change nothing else there.
- `day_distance` is always the distance between `bill_date` and `operation_date`; `reasons` is empty for `none`.
- ISO days compare as strings; the window can be checked with `dayDistance` and the order of the days.
- The tolerance is an integer percent constant, checked in cents without floats: `charged * 100 <= billed * (100 + percent)`.
- Each constant has a comment on where it comes from: the days from the ticket, checked on the maib fixtures (3 of 390 purchases confused by the 15% rule on the same day, 22 over the whole window).
- The function's comment says that `strong` is linked by default, so a doubtful pair must be `weak`.
- Export only what is imported elsewhere, the spec file included (knip).

- [ ] **Step 4: Run the tests to see them pass**

Run: `npm test -- src/modules/bill/bank-bill-match.spec.ts src/modules/bill/bill-duplicates`
Expected: PASS, the existing duplicate tests included.

- [ ] **Step 5: Run the whole check**

Run: `npm run verify`
Expected: exit code 0.

- [ ] **Step 6: Commit**

```bash
git add src/modules/bill/bank-bill-match.ts src/modules/bill/bank-bill-match.spec.ts src/modules/bill/bill-duplicates.ts
git commit -m "feat(bill): match a bank transaction with a bill (HAN-75)"
```
