# HAN-77 Bank Operation Type Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A pure function that tells spending from income, transfers, cash withdrawals and refunds in a bank statement, and the status a row starts with.

**Architecture:** Each bank has a table of rules: how the description starts, and the type for a debit and for a credit. A shared function folds the description, takes the first rule that has a type for the row's sign, and otherwise falls back to the sign alone.

**Tech Stack:** TypeScript, Jest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-24-han-77-operation-type-design.md`

## Global Constraints

- Only two new files, both in `src/modules/bank-import`: `operation-type.ts` and `operation-type.spec.ts`. No database, module, endpoint or caller (HAN-78 calls it).
- An unknown debit is `expense`, an unknown credit is `income`. A debit is never `income` or `refund`; a credit is never `expense` or `cash_withdrawal`.
- Rules are a `Record<BankCode, …>`, so a new bank without rules does not compile.
- No `eslint-disable`, `@ts-ignore`, `as any`, and no change to lint, knip, jscpd or tsconfig settings.
- No person's name in the tests (the December fixture has one).

## Review Focus

1. **A shop whose name starts like a rule** (`ATMOSFERA`, `MAIB P2PLUS`) must stay spending: rules match whole words.
2. **A known start with the opposite sign** (`ATM MAIB` credited, `Transfer RETURNAREA SUMEI` debited) must fall back to the sign.
3. **A description wrapped inside the words of a rule** (`Transfer\nMIA de iesire`) must still match.
4. **Romanian diacritics, precomposed or combining** (`ieșire`, `RETURNĂREA`) must match the plain spelling.
5. **An empty description** must not crash and must follow the sign.

All five are pinned in Task 1.

---

### Task 1: Operation type and initial status

**Files:**
- Create: `src/modules/bank-import/operation-type.ts`
- Test: `src/modules/bank-import/operation-type.spec.ts`

**Interfaces:**
- Consumes: `BankCode`, `BankTransactionType`, `BankTransactionStatus` from `src/types`.
- Produces:
  - `classifyOperation(bank: BankCode, row: OperationRow): BankTransactionType`, where `OperationRow` is `{ amount: string; raw_merchant: string }` (a `BankTransaction` fits)
  - `initialStatus(type: BankTransactionType): BankTransactionStatus.NEW | BankTransactionStatus.SKIPPED`

- [ ] **Step 1: Write the failing tests**

`describe('classifyOperation')`, one `it.each` table `[raw_merchant, amount, type]` for `BankCode.MAIB`.

Rows as maib prints them:

| raw_merchant | amount | type |
|---|---|---|
| `A2A de intrare pe cardul 000000***0000` | `10000.00` | `transfer` |
| `A2A de iesire pe cardul 000000***0000` | `-500.00` | `transfer` |
| `P2P de iesire de pe cardul 000000***0000` | `-9032.00` | `transfer` |
| `Transfer MIA de iesire de pe contul 10000000001` | `-703.50` | `transfer` |
| `MAIB P2P` | `-530.00` | `transfer` |
| `ATM MAIB FOURCHETTE C` | `-5005.00` | `cash_withdrawal` |
| `Transfer RETURNAREA SUMEI ACHITATE DD 26.06.` | `500.00` | `refund` |
| `Transfer Retragere Cashback` | `76.65` | `income` |
| `Achitare prin QR MIA Starnet` | `-340.00` | `expense` |
| `Energocom` | `-504.75` | `expense` |
| `LINELLA 222` | `-55.69` | `expense` |
| `REWE Markt GmbH-Zw` | `-831.16` | `expense` |

Edge cases:

| raw_merchant | amount | type |
|---|---|---|
| `P2P de intrare pe cardul 000000***0000` | `100.00` | `transfer` |
| `Transfer MIA de intrare pe contul 10000000001` | `100.00` | `transfer` |
| `MAIB P2P` | `530.00` | `transfer` |
| `ATM MAIB` | `100.00` | `income` |
| `Transfer RETURNAREA SUMEI ACHITATE` | `-500.00` | `expense` |
| `Transfer Retragere Cashback` | `-76.65` | `expense` |
| `Transfer catre magazin` | `-10.00` | `expense` |
| `ATMOSFERA` | `-10.00` | `expense` |
| `MAIB P2PLUS` | `-10.00` | `expense` |
| `CAFE ATM` | `-10.00` | `expense` |
| `LINELLA 222` | `55.69` | `income` |
| `Transfer\nMIA  de iesire` | `-10.00` | `transfer` |
| `p2p DE IEȘIRE` | `-10.00` | `transfer` |
| `Transfer RETURNĂREA SUMEI` | `10.00` | `refund` |
| the row above after `.normalize('NFD')` | `10.00` | `refund` |
| `''` | `-10.00` | `expense` |
| `''` | `10.00` | `income` |

`describe('initialStatus')`, `it.each`: `expense` → `new`; `income`, `transfer`, `cash_withdrawal`, `refund` → `skipped`.

- [ ] **Step 2: Run the tests to see them fail**

Run: `npm test -- src/modules/bank-import/operation-type.spec.ts`
Expected: FAIL, `Cannot find module './operation-type'`.

- [ ] **Step 3: Implement `operation-type.ts`**

maib's rules, in this order; a dash means no type for that sign:

| starts with (folded) | debit | credit |
|---|---|---|
| `a2a de`, `p2p de`, `transfer mia de`, `maib p2p` | `transfer` | `transfer` |
| `atm` | `cash_withdrawal` | — |
| `transfer returnarea sumei` | — | `refund` |

- Folding: NFD, drop `\p{M}`, lower case, every run of whitespace is one space, trim.
- A start matches when the folded description equals it or continues with a space.
- A debit is an `amount` that starts with `-`; the database already refuses zero.
- Comments say why, not what: an unknown debit is an expense so that spending is never hidden; "Retragere Cashback" is income although "retragere" means withdrawal.
- Export only what is imported elsewhere, the spec file included (knip).

- [ ] **Step 4: Run the tests to see them pass**

Run: `npm test -- src/modules/bank-import/operation-type.spec.ts`
Expected: PASS, 34 tests.

- [ ] **Step 5: Run the whole check**

Run: `npm run verify`
Expected: exit code 0.

- [ ] **Step 6: Commit**

```bash
git add src/modules/bank-import/operation-type.ts src/modules/bank-import/operation-type.spec.ts
git commit -m "feat(bank-import): tell spending from transfers, cash and income (HAN-77)"
```
