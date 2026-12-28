# maib PDF Statement Parser Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `readStatement(file)` turns a maib PDF statement into signed bank operations plus warnings about anything it could not read.

**Architecture:** Two steps. `extractPdfText` (bank-agnostic, in `src/common`, shared with the fixture script) returns text items with coordinates. `parseMaibStatement` is a pure function over those items, so the JSON fixtures feed it directly. `readStatement` joins them, recognizes the bank and maps failures to `BankImportErrorCode`.

**Tech Stack:** TypeScript, Jest, `pdfjs-dist` (moves from devDependencies to dependencies). No new packages.

**Spec:** `docs/superpowers/specs/2026-12-28-maib-pdf-parser-design.md`. Format reference: `test/fixtures/bank-statements/maib/README.md`.

## Global Constraints

- No database, Nest provider, endpoint or `index.ts` export: HAN-78 calls this from inside the module.
- Nothing is dropped silently: a table line that is not understood becomes a warning. The only lines skipped without one are the page header and footer, everything after `Sfârșitul extrasului de cont`, and rows under `Tranzacții în procesare`.
- Money never passes through a float: strings and `BigInt` cents only.
- Error messages and logs hold no statement text. Only `unread_row.text` carries it.
- The full account number and the holder's name from a section heading never leave the parser.
- Limits: 5 MB (`5 * 1024 * 1024`), 150 pages, 100 000 text items.
- Tolerances: 1 pt for one line (`y`), 1.5 pt for a column edge.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, knip, jscpd, arch or tsconfig settings.
- Tests name no person (the December fixture has one).
- Run everything on Node 24: `export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH"`.

## Review Focus

1. **The wrapped second line of an unread row** must join that row's warning, not the description of the operation above it.
2. **A new kind of "not processed" block under an unknown heading** must not become spending: a row without a processing date is unread.
3. **A page whose table header is missing or changed** must report its dated rows as unread, not skip the page.
4. **An account in EUR** must give operations in EUR, not MDL.
5. **Amounts of a million and more** (`1 234 567.89`) must keep every group of digits.

All five are pinned in Task 2.

---

### Task 1: Shared PDF text extraction

**Files:**
- Create: `src/common/utils/pdf-text.ts`
- Test: `src/common/utils/pdf-text.spec.ts`
- Modify: `scripts/bank-statement-fixtures/extract.ts` (keeps only `periodOf`), `scripts/bank-statement-fixtures/types.ts`, `scripts/bank-statement-fixtures.ts`
- Modify: `package.json`, `package-lock.json`

**Interfaces:**
- Produces:

```ts
/** One text run, in PDF points (origin bottom-left). */
export interface PdfTextItem { s: string; x: number; y: number; w: number; h: number; f: number }
export interface PdfTextPage { width: number; height: number; items: PdfTextItem[] }
export interface PdfText { fonts: { bold: boolean }[]; pages: PdfTextPage[] }
export interface PdfTextLimits { pages: number; items: number }
/** Not a PDF, damaged, password-protected or over a limit. */
export class PdfReadError extends Error {}
export async function extractPdfText(data: Uint8Array, limits?: PdfTextLimits): Promise<PdfText>
```

- [ ] **Step 1: Write the failing tests** in `pdf-text.spec.ts`

`FIXTURES` = `test/fixtures/bank-statements/maib` resolved from `__dirname`.

- `reads the text the fixture holds`: for both fixtures, `extractPdfText(pdf)` has the page count and, page by page, the `s` values of the JSON; every `x` and `y` within 0.5; each item's `fonts[f].bold` equals the JSON's.
- `leaves the caller's buffer intact`: `data.length` is unchanged after the call.
- `it.each` rejecting with `PdfReadError`: `'hello'`; the December PDF cut to 9 000 bytes; an empty array; a PDF with a password (below).
- `refuses more pages than allowed`: June fixture, `{ pages: 11, items: 100_000 }` → `PdfReadError`; with `pages: 12` it resolves.
- `refuses more items than allowed`: December fixture, `{ pages: 2, items: 100 }` → `PdfReadError`.

`pdfjs` answers this text with `PasswordException` (checked):

```ts
const KEY = `<${'41'.repeat(32)}>`;
const LOCKED_PDF = `%PDF-1.4
1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj
2 0 obj <</Type/Pages/Kids[]/Count 0>> endobj
3 0 obj <</Filter/Standard/V 1/R 2/P -4/O ${KEY}/U ${KEY}>> endobj
trailer <</Root 1 0 R/Encrypt 3 0 R/ID[<00><00>]>>
%%EOF`;
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm test -- src/common/utils/pdf-text.spec.ts`
Expected: FAIL, cannot find module `./pdf-text`.

- [ ] **Step 3: Move the extraction**

Move `FontTable`, `extractPage` and `extractPdf` (renamed `extractPdfText`) from `extract.ts`, with these changes:
- `await import('pdfjs-dist/legacy/build/pdf.mjs')` stays outside the `try`: a broken install is not a bad file.
- Any error while opening or reading becomes `PdfReadError('The PDF could not be read', { cause })`. The page limit is checked before the first page is read, the item limit after each page.
- `task.destroy()` stays in `finally`.

In `types.ts`, `StatementFixture extends PdfText` with its `source`; `FixtureItem` and `FixturePage` become aliases of the shared types, `FixtureFont` goes. The script imports `extractPdfText` from `../src/common/utils/pdf-text`.

- [ ] **Step 4: Move `pdfjs-dist` to `dependencies`** with the same range, then `npm install --package-lock-only`. `git diff package-lock.json` must show only `pdfjs-dist` and `@napi-rs/canvas*` losing `dev`/`devOptional` flags. `node_modules` here is a symlink to the main checkout: never run a plain `npm install`.

- [ ] **Step 5: Run the tests, then the fixture script**

Run: `npm test -- src/common/utils/pdf-text.spec.ts` → PASS.
Run: `npm run fixtures:bank-statement -- test/fixtures/bank-statements/maib/2026-12-01_2026-12-13.pdf <scratch dir>/dec`
Expected: it extracts and prints `pages 2, items 330`. An already anonymized file may stop at the leak check; that is the old behaviour. Run the same command in the main checkout (`../..`, unchanged script) and expect the same output. `git status` shows no change under `test/fixtures`.

- [ ] **Step 6: Commit** — `refactor(scripts): share PDF text extraction with the app (HAN-78)`

---

### Task 2: maib rules

**Files:**
- Create: `src/modules/bank-import/statement/parsed-statement.ts` (types only)
- Create: `src/modules/bank-import/statement/maib-statement.ts`
- Test: `src/modules/bank-import/statement/maib-statement.spec.ts`

**Interfaces:**
- Consumes: `PdfText` from Task 1; `classifyOperation(bank, { amount, raw_merchant })` in the test.
- Produces, in `parsed-statement.ts`: `ParsedStatement`, `ParsedOperation`, `StatementWarning` exactly as in the spec's «Контракт».
- Produces, in `maib-statement.ts`:

```ts
export function isMaibStatement(text: PdfText): boolean
/** Null when there is no operations table, no account currency, or no row could be read. */
export function parseMaibStatement(text: PdfText): ParsedStatement | null
```

- [ ] **Step 1: Write the failing tests**

Helper `load(period): PdfText` reads the JSON fixture afresh for each test, so a test may edit it.

`describe('fixtures')`:

| Fixture | operations | `expense` by `classifyOperation` | warnings | sum out / in / fee |
|---|---|---|---|---|
| `2026-06-01_2026-11-30` | 420 | 366 | `[]` | 266046.57 / 266043.65 / 5.00 |
| `2026-12-01_2026-12-13` | 33 | 24 | `[]` | 26932.60 / 33139.00 / 0.00 |

Then, with `toEqual` on the whole operation:
- first June row: `{ account_mask: '0001', operation_date: '2026-06-02', booking_date: '2026-06-02', amount: '10000.00', currency: 'MDL', original_amount: null, original_currency: null, fee: null, balance_after: '10024.92', raw_merchant: 'A2A de intrare pe cardul 539702***0000' }`
- the `REWE Markt GmbH-Zw` row charged `-831.16`: `original_amount: '-40.70'`, `original_currency: 'EUR'`, `account_mask: '0000'`
- the row starting `ATM MAIB`: `amount: '-5005.00'`, `original_amount: '-5000.00'`, `original_currency: 'MDL'`, `fee: '5.00'`
- `joins a description across pages`: the June operation of 2026-11-11 for `3166.00` ends with `539702***0000`
- `leaves out rows in processing`: no December operation has `amount` `-23.99`
- `keeps the holder and the account number out`: `JSON.stringify(result)` contains neither `ION P` nor, outside `raw_merchant`, `10000000001`

`describe('damaged statements')`, each editing the December fixture; the untouched operations stay, and an unread row that had an amount also brings the matching `total_mismatch`:
- the `ZAKAZ EXPRESS 21` row (`-2 510.03`, page 2) without its ieșiri item → `unread_row`, page 2, text containing `ZAKAZ EXPRESS 21`; plus `total_mismatch` `{ total: 'out', expected: '26932.60', actual: '24422.57' }`
- `it.each` on the same row → `unread_row`: original amount without its minus; operation date `2026-02-30`; ieșiri `0.00` with original `0.00`; currency `XXX`; an extra item at x 200; no balance; no processing date
- **(Review Focus 1)** the wrapped `CENTRU RECOLTARE` / `BUCUR` row without its balance → one `unread_row` whose text contains both words; the operation above keeps `raw_merchant: 'PEGAS TOPAZ 1'`
- **(Review Focus 2)** heading text `Tranzacții în procesare` replaced by `Tranzacții blocate` and `#Cardul` by `#Blocat` → all three rows below it are `unread_row`, plus one for the heading; 33 operations
- an unknown bold heading in place of `#Cardul` on page 1 → one `unread_row` for it; the operations below have `account_mask: null`
- **(Review Focus 3)** page 2 without its bold header items → every dated row of page 2 is `unread_row` with page 2; page 1's operations stay
- `Total ieșiri:` item removed → `{ kind: 'total_missing', total: 'out' }` and 33 operations
- `Total intrări:` value `33 139.01` → `total_mismatch` `{ total: 'in', expected: '33139.01', actual: '33139.00' }`

`describe('other accounts')`:
- **(Review Focus 4)** `Valuta contului:` value `EUR` → every operation has `currency: 'EUR'`, and MDL rows keep `original_currency: 'MDL'`
- **(Review Focus 5)** ieșiri `1 234 567.89` with original `-1 234 567.89` → `amount: '-1234567.89'`, `original_amount: null`

`describe('nothing to read')`:
- no table header on any page → `null`; `Valuta contului:` removed → `null`; the balance removed from every row → `null`
- all rows and headings removed and the three totals set to `0.00` → `operations: []`, `warnings: []`

`describe('isMaibStatement')`: true for both; false without the `AGRNMD2X` item, without `EXTRAS DE CONT`, and for `{ fonts: [], pages: [] }`.

- [ ] **Step 2: Run them to see them fail**

Run: `npm test -- src/modules/bank-import/statement`
Expected: FAIL, cannot find module `./maib-statement`.

- [ ] **Step 3: Implement**

Order of work: group a page's items into lines → find the table → classify each line → build operations → compare totals. The decisions the tests do not show:

- Lines run top to bottom, items left to right. A page's table starts after the bold line whose only item is `tranzacție`; the page number is the line `N din M` below y 50.
- Columns: left edge 40, 95, 150, 305 (dates, description, currency code); right edge 300, 380, 435, 485, 555 (original amount, ieșiri, intrări, comision, balance).
- A bold line whose first item is `#Cont` or `#Cardul` opens a section; `account_mask` is the last 4 characters of the next item. A bold line starting with `Tranzacții în procesare` opens the block to skip; the next section heading ends it. Any other bold line is unread and sets the mask to `null`.
- Continuation lines wait: a row is judged only when the next row, heading or the end of the table comes, so its warning has the whole text (items joined with a space).
- `comision` is optional and `fee` is `null` without it. Every other field is required.
- Amounts match `/^-?\d{1,3}(?: \d{3})*\.\d{2}$/`. Dates match `YYYY-MM-DD` and must exist in the calendar.
- `original_*` is `null` when both currency and absolute amount equal the account's.
- A row's warning carries the page it starts on. Warnings come in statement order, totals last (`out`, `in`, `fee`).

- [ ] **Step 4: Run the tests** — same command. Expected: PASS.

- [ ] **Step 5: Commit** — `feat(bank-import): read operations from a maib statement (HAN-78)`

---

### Task 3: From a file to a statement

**Files:**
- Create: `src/modules/bank-import/statement/read-statement.ts`
- Test: `src/modules/bank-import/statement/read-statement.spec.ts`

**Interfaces:**
- Consumes: `extractPdfText`, `PdfReadError` (Task 1); `isMaibStatement`, `parseMaibStatement`, `ParsedStatement` (Task 2).
- Produces, for HAN-78:

```ts
export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;
export class StatementReadError extends Error {
  readonly code: BankImportErrorCode.UNSUPPORTED_FILE | BankImportErrorCode.PARSE_FAILED;
}
export async function readStatement(file: Uint8Array): Promise<ParsedStatement>
```

- [ ] **Step 1: Write the failing tests**

- `reads a PDF like its JSON`: for both fixtures, `readStatement(pdf)` `toEqual` `parseMaibStatement(json)`, with `bank: 'maib'`, `format: 'pdf'`.
- `it.each` rejecting with `code: 'unsupported_file'`: `'hello'`; an empty file; `MAX_STATEMENT_BYTES + 1` bytes starting with `%PDF-1.4`; a one-page PDF made with `pdf-lib` that says `Invoice 42`.
- `parse_failed`: a `pdf-lib` page with `AGRNMD2X` and `EXTRAS DE CONT` and no table.
- `says nothing about the content`: the messages of the last two errors contain neither `Invoice` nor `AGRNMD2X`.

- [ ] **Step 2: Run them to see them fail** — `npm test -- src/modules/bank-import/statement/read-statement.spec.ts`. Expected: FAIL, cannot find module.

- [ ] **Step 3: Implement.** Size check → `extractPdfText` with 150 pages and 100 000 items → first reader in a list of `{ matches, parse }` that matches (maib is the only entry) → `parse`. `PdfReadError` or no reader → `unsupported_file`, keeping `cause`; `null` from `parse` → `parse_failed`. Any other error passes through: it is ours, not the file's.

- [ ] **Step 4: Run the tests** — same command. Expected: PASS.

- [ ] **Step 5: Check the compiled code and the whole gate**

Run: `npm run build`, then
`node -e "require('./dist/modules/bank-import/statement/read-statement').readStatement(new Uint8Array(require('fs').readFileSync('test/fixtures/bank-statements/maib/2026-06-01_2026-11-30.pdf'))).then(r => console.log(r.operations.length, r.warnings.length))"`
Expected: `420 0`.
Run: `npm run verify`. Expected: every step green.

- [ ] **Step 6: Update `test/fixtures/bank-statements/maib/README.md`** if the parser showed anything it states wrongly (known: it says 109 wrapped rows; count them from the parser and correct the number if it differs).

- [ ] **Step 7: Commit** — `feat(bank-import): recognize and read a statement file (HAN-78)`
