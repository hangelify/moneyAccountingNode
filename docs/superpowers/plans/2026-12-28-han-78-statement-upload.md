# HAN-78 Statement Upload Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task, test-driven. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A member uploads a maib PDF and gets its preview in the same answer; a hostile PDF cannot stop the server.

**Architecture:** `POST` creates a `processing` import, reads the file in a limited child process, saves rows and warnings in one transaction and answers with the preview that `GET …/preview` also gives. Process limits are a generic helper in `src/common`; grouping and sums are a pure function. The lifecycle stays in `BankImportService`.

**Tech Stack:** NestJS 12, MikroORM 7, PostgreSQL 16, `node:child_process`, pdfjs-dist, Jest.

**Spec:** `docs/superpowers/specs/2026-12-28-han-78-statement-upload-design.md`

## Global Constraints

- One PDF in the field `file`, at most 5 MB (`MAX_STATEMENT_BYTES`), maib only. 10 uploads a minute (`@Throttle`), never `UserThrottlerGuard`.
- Child process: 10 000 ms, 256 MB of heap, 600 MB of its own memory checked every 50 ms, no environment, no output, 1 parse at a time.
- Text: a description of at most 500 characters, 500 000 characters in a file.
- Statuses and `reason` values are those of the spec's table. No outcome of a request leaves an import in `processing`.
- `GET :id` keeps its shape apart from a nullable `bank`; warnings are only in the preview.
- `candidate_bill` is always null; `linked` and `maybe_linked` are always empty.
- Bank text (rows, warnings) never enters a log or an error body. The file is never stored.
- Each group has two sums, `sum_out` and `sum_in`. `merchant` is the household's name of a known shop, the cleaned name of an unknown one, and the bank's text for anything but an expense.
- Amounts are signed strings with two decimals. No floats: whole cents in `bigint`.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, arch, jscpd, knip, Squawk or tsconfig settings or baselines. Entities import only from `src/types` and `src/entities`.
- `src/modules/bank-import/index.ts` never exports the upload or preview service: `household` imports that barrel and `market` imports `household`, so it would be a cycle.
- Commits carry the configured git identity only: no `Co-Authored-By`, no «Generated with», no other attribution. Do not push.

## Test Environment

Node 24 (`nvm use 24`; the shell defaults to 22), then `npm ci`. Port 5432 belongs to another project (`keyword_suggestion_postgres`): never stop, change or connect to it. Start an own server:

```bash
docker run -d --rm --name han78_postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55478:5432 postgres:16-alpine
```

Below, `E2E` stands for:

```bash
DB_HOST=127.0.0.1 DB_PORT=55478 DB_USER=postgres DB_PASSWORD=postgres E2E_DB_NAME=accounting_han78_e2e E2E_REDIS_DB=12 npm run test:e2e --
```

When finished: `docker stop han78_postgres`, and no other container.

## Review Focus

1. **The user cancels while the file is read:** no rows and no warnings are saved, the answer is 409 `not_pending`. Pinned in Task 6.
2. **The same foreign PDF uploaded twice:** 422 both times, never 409: a failed import does not hold its file. Pinned in Task 6.
3. **The database refuses a row:** the import becomes `failed`, and the log has no bank text. Pinned in Task 6.
4. **A confirmed statement with warnings but no rows:** its warning text is erased too. Pinned in Task 4.
5. **A parse that was stopped:** the next upload works at once. Pinned in Tasks 2 and 6.

---

### Task 1: Values the database can hold

**Files:**
- Modify: `src/modules/bank-import/statement/maib-values.ts`, `src/modules/bank-import/statement/maib-table.ts` (`toLines`)
- Test: `src/modules/bank-import/statement/maib-statement.spec.ts`

**Interfaces:**
- Produces: no new name. `isDate` refuses year `0000`; `toAmount` returns null above 17 integer digits; `fromCents(cents: bigint): string` also takes negative cents, for Task 5.

- [ ] **Step 1: Write the failing tests** with the spec file's own helpers (`load`, `find`, `cell`, `parse`, `SHOP`), on the December fixture:

| Test | Damage | Assertion |
|---|---|---|
| `reports a row of year 0000` | the row's first date `0000-12-05` | 32 operations; the first warning is `unread_row`, its text contains `0000-12-05` |
| `reports a sum of 18 digits` | cells 300 and 380: `-123 456 789 012 345 678.00` and the same without the minus, as in `reads millions` | 32 operations, an `unread_row` |
| `reads a sum of 17 digits` | the same with `12 345 678 901 234 567.00` | `amount` is `-12345678901234567.00` |
| `strips NUL and broken Unicode from a description` | `SHOP` item becomes `LIN\0EL\ud800LA \u{1F600}` | `raw_merchant` starts with `LINELLA \u{1F600}` |
| `strips them from a warning` | the same item, and the row's amount cell removed | warning text contains `LINELLA`, neither `\0` nor `\ud800` |
| `drops an item left empty` | an item `\0` added on the row, outside the columns | 33 operations, no warnings |
| `gives up on an empty period with a stray line` | the damage of `accepts a period without operations`, plus one item inside the table at x 40 with the text `x` | `parseMaibStatement` returns null (passes already: it guards the rule) |

- [ ] **Step 2: Run them.** `npm test -- maib-statement`. Expected: FAIL, all but the 17 digits and the last.
- [ ] **Step 3: Implement.** In `toLines`, before grouping, copy each item with `s.replaceAll('\0', '').replace(/\p{Cs}/gu, '')` (with `u`, `\p{Cs}` matches only unpaired surrogates) and drop the ones that are blank. `extractPdfText` stays: the fixtures script relies on its exact text.
- [ ] **Step 4: Run them again.** `npm test -- bank-import`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(bank-import): refuse values the database cannot hold (HAN-78)`

---

### Task 2: Read a statement in a limited process

**Files:**
- Create: `src/common/utils/limited-process.ts`, `src/common/utils/limited-process-child.ts`, `src/modules/bank-import/statement/statement.child.ts`, `src/modules/bank-import/statement/statement-parser.ts`
- Modify: `src/modules/bank-import/statement/read-statement.ts`
- Test: `src/common/utils/limited-process.spec.ts`, `src/modules/bank-import/statement/statement-parser.spec.ts`, `src/modules/bank-import/statement/read-statement.spec.ts`

**Interfaces:**
- Produces:

```ts
// limited-process.ts
export interface ProcessLimits { timeoutMs: number; heapMb: number; memoryMb: number }
export class ProcessLimitError extends Error { constructor(readonly limit: 'time' | 'memory') }
export class ProcessCrashError extends Error { constructor(readonly code: string) }
/** The first message of the script. Settles once the process has ended. */
export function runInProcess<T>(script: string, input: unknown, limits: ProcessLimits): Promise<T>

// limited-process-child.ts: the script's side
export function answerParent(answer: (input: unknown) => Promise<unknown>): void

// statement.child.ts
export type StatementReply =
  | { ok: true; statement: ParsedStatement }
  | { ok: false; code: StatementReadError['code']; bank: BankCode | null; message: string };

// statement-parser.ts
@Injectable()
export class StatementParser {
  /** Throws StatementReadError when the file is to blame, another Error when we are. */
  parse(file: Uint8Array): Promise<ParsedStatement>;
}

// read-statement.ts: StatementReadError gains
readonly bank: BankCode | null; // set when the bank was recognized
```

- [ ] **Step 1: Write the failing helper tests.** Scripts are `.cjs` files in a temporary directory; limits 10 000 ms, 128 MB, 400 MB unless given:

| Test | Script | Assertion |
|---|---|---|
| `returns the answer` | sends `input * 2` | `42` for `21` |
| `passes bytes on` | sends the type and length of its input | a `Uint8Array` |
| `stops a process that keeps running after its answer` | sends its pid, then `setInterval` | the pid is gone when the promise settles |
| `gives it nothing of our environment, flags or output` | sends `process.env`, `process.execArgv` and what its output is | empty, the heap flag only, `/dev/null` |
| `stops an endless loop` | `for(;;);`, 500 ms | `ProcessLimitError`, `limit: 'time'` |
| `takes for a memory limit` | small objects, one large array, buffers, SIGKILL from outside | `limit: 'memory'` |
| `reports a crash without its text` | a thrown error, `process.exit(3)`, SIGSEGV | `ProcessCrashError` without the error's text |
| `runs again after a stopped process` | the loop, then the first script | `42` |
| `a … child dies with its parent` | busy or waiting, its parent killed | the pid is gone |

- [ ] **Step 2: Write the failing parser tests.** Both fixture PDFs: `parse(file)` equals `await readStatement(file)`, with 420 and 33 operations. `new Uint8Array([1, 2, 3])`: `StatementReadError`, `unsupported_file`, `bank: null`. With `runInProcess` mocked (`jest.mock`, the real one by default) to reject once with `new ProcessLimitError('time')`, then `('memory')`: `StatementReadError`, `unsupported_file`, `bank: null`; with `new Error('x')`: the same error comes out. In `read-statement.spec.ts`: the maib file without its table has `bank: 'maib'`, the foreign PDF `bank: null`.
- [ ] **Step 3: Run them.** `npm test -- limited-process statement`. Expected: FAIL, the modules do not exist.
- [ ] **Step 4: Implement the helper.** `fork` with `serialization: 'advanced'`, `env: {}`, ignored output and only our own `execArgv` (`--max-old-space-size`, and `-r ts-node/register/transpile-only` for a `.ts` script). Memory is `VmRSS` of `/proc/<pid>/status` in a 50 ms interval; without `/proc` only the heap and the time are limited. Keep the first outcome (message, error, limit), send SIGKILL, and settle in `exit`; clear both timers there. An end by SIGABRT (V8 with a full heap) or SIGKILL (the kernel) without an answer is the memory limit, any other a `ProcessCrashError`. The parent raises the child's `oom_score_adj`. The child ends itself when its parent is gone: a watchdog thread sees it even while the main one is busy.
- [ ] **Step 5: Implement the script and the parser.** The script calls `readStatement` through `answerParent` and answers with a `StatementReply`; an error that is not a `StatementReadError` is rethrown. The parser starts ``join(__dirname, `statement.child${extname(__filename)}`)``. It imports `StatementReply` from the script as a type: that is also what tells knip the file is used. Give each entry of `PDF_READERS` its `bank`, and replace the warning in the comment of `readStatement` with a pointer to `StatementParser`.
- [ ] **Step 6: Run the command of step 3 again.** Expected: PASS, and jest exits by itself.
- [ ] **Step 7: Check the compiled script** under Node 24:

```bash
npm run build && node -e "
const { StatementParser } = require('./dist/modules/bank-import/statement/statement-parser.js');
new StatementParser().parse(require('fs').readFileSync('test/fixtures/bank-statements/maib/2026-06-01_2026-11-30.pdf'))
  .then((s) => console.log(s.operations.length))"
```

Expected: `420`. Then `npm run arch && npm run knip`: clean.
- [ ] **Step 8: Commit** `feat(bank-import): read statements in a limited process (HAN-78)`

---

### Task 3: Nullable bank and stored warnings

**Files:**
- Create: `src/migrations/Migration20261228140000_AddBankImportWarnings.ts`, `src/migrations/Migration20261228140001_ValidateBankImportBankCheck.ts`, `src/types/bank-statement-warning.ts`
- Modify: `src/entities/bank-import.entity.ts`, `src/migrations/.snapshot-accounting.json`, `src/modules/bank-import/bank-import.service.ts`, `src/modules/bank-import/dto/bank-import-response.dto.ts`, `src/modules/bank-import/bank-import.mapper.ts`, `src/modules/bank-import/cleared-bank-text.ts`, `src/modules/bank-import/index.ts`, `src/modules/bank-import/statement/parsed-statement.ts`, `src/modules/household/household-copy-columns.ts`, `src/modules/household/household-copy.ts`
- Test: `test/bank-import-schema.int-spec.ts`, `src/modules/bank-import/bank-import.int-spec.ts`, `src/modules/bank-import/bank-import.service.spec.ts`, `src/modules/household/household-copy.int-spec.ts`, `src/modules/retention/bank-import-retention.int-spec.ts` (calls of `create`), `test/bank-imports.e2e-spec.ts`

**Interfaces:**
- Consumes: nothing of Tasks 1 and 2.
- Produces:

```ts
// src/types/bank-statement-warning.ts: StatementTotal and StatementWarning move here,
// as entities may not import a module; `text` of unread_row becomes optional (erased later).
BankImport.bank?: BankCode | null;
BankImport.warnings: StatementWarning[]; // jsonb not null default '[]'

// BankImportService
create(args: { householdId; userId; format; fileSha256 }): Promise<{ id: string }> // no bank
finishParsing(tx, importId, read: { bank: BankCode; warnings: StatementWarning[] }): Promise<boolean>
markFailed(importId, code: BankImportErrorCode, bank: BankCode | null): Promise<boolean>

// cleared-bank-text.ts, exported from index.ts
/** SQL value: the warnings of a bank_imports row without the text of unread rows. */
export function clearedWarnings(row: string): string
```

- [ ] **Step 1: Write the failing schema tests** in the style of the file: `bank` may be null for `processing`, `failed` and `cancelled`; null with `pending` or `confirmed` fails with `23514` and `bank_imports_bank_check`; `warnings` defaults to `[]`. Down and up again works while a failed import without a bank exists: it is deleted, others stay. Add both migrations to the file's existing down/up sequence.
- [ ] **Step 2: Write the failing lifecycle tests.** `create` leaves `bank` null and `warnings` `[]`. `finishParsing` with `[{ kind: 'unread_row', page: 3, text: 'P2P IVAN' }]` sets `pending`, `maib`, and the same array, with `jsonb_typeof(warnings) = 'array'`. `markFailed(id, 'parse_failed', 'maib')` and `(id, 'unsupported_file', null)` keep their bank. A finish that comes after a cancel stores no warnings.
- [ ] **Step 3: Write the failing copy and list tests.** Copy: a confirmed import with the warning above and a `total_missing` one gives the copy `[{ kind: 'unread_row', page: 3 }, { kind: 'total_missing', total: 'in' }]`, while the source keeps its text; an import without warnings gives `[]`; a failed import without a bank is not copied. E2e: a failed import with a null bank has `bank: null` in the list and in `GET :id`, and neither answer has the property `warnings`.
- [ ] **Step 4: Run them.** `npm test -- bank-import.service`, `E2E "bank-import|household-copy"`. Expected: FAIL.
- [ ] **Step 5: Write the migrations.** This SQL ran on PostgreSQL 16. First file, after the two `set local` timeouts of the other migrations:

```sql
-- squawk-ignore ban-drop-not-null
alter table "bank_imports" alter column "bank" drop not null;
alter table "bank_imports" add column "warnings" jsonb not null default '[]';
alter table "bank_imports" add constraint "bank_imports_bank_check" check (bank is not null or status::text not in ('pending', 'confirmed')) not valid;
```

Above the ignore, as in `AddGroupLimitTarget`, say why it is safe: only the new version writes null. The second file validates the constraint, like `ValidateMarketCategory`. `down` of the first: drop the check and the column, `delete from "bank_imports" where "bank" is null` (attempts that hold no rows), set `not null`.
- [ ] **Step 6: Change the entity** (`@Check` with the same expression, `defaultRaw` for the jsonb) and update the snapshot as README, «Rules for new migrations», says. Run `MIGRATIONS_BASE=origin/dev npm run migrations:lint`; `npm run migration:drift` against the database the e2e run left (`DB_*` as in `E2E`, `DB_NAME=accounting_han78_e2e`). Expected: both clean.
- [ ] **Step 7: Implement the rest.** `clearedWarnings`, tried on PostgreSQL 16:

```sql
coalesce((select jsonb_agg(w.item - 'text' order by w.n)
  from jsonb_array_elements(<row>.warnings) with ordinality w(item, n)), '[]'::jsonb)
```

In the copy, `warnings` joins `COPIED_COLUMNS.bank_imports` and the remap `clearedWarnings('s')`. In the DTO `bank` is `BankCode | null`, `nullable: true`: «Null while the file is being read and when it is not a statement of a known bank».
- [ ] **Step 8: Run the commands of step 4 and `E2E retention`.** Expected: PASS.
- [ ] **Step 9: Commit** `feat(bank-import): store statement warnings, allow an unknown bank (HAN-78)`

---

### Task 4: Erase the text of warnings

**Files:**
- Modify: `src/modules/bank-import/bank-import.service.ts` (`cancel`), `src/modules/retention/retention.service.ts`, `README.md`, `.env.example`
- Test: `src/modules/bank-import/bank-import.int-spec.ts`, `src/modules/retention/bank-import-retention.int-spec.ts`

**Interfaces:**
- Consumes: `clearedWarnings(row)` (Task 3).
- Produces: `RetentionService.scrubBankWarnings(now = new Date()): Promise<number>`, the number of imports cleared.

- [ ] **Step 1: Write the failing tests.** `DIRTY` is the pair of warnings of Task 3, step 3, and `CLEAN` the same without `text`.

| Test | Assertion |
|---|---|
| `cancel erases the text of warnings` | a pending import with `DIRTY` → `cancelled`, `CLEAN` |
| `ends like BankImportService.cancel` (existing) | both imports start with `DIRTY`; their columns are equal and `CLEAN` |
| `erases the text of warnings confirmed 31 days ago` | `CLEAN`; every other column unchanged |
| `leaves those confirmed 29 days ago` | `DIRTY` |
| `erases it in an import without rows` | `CLEAN` |
| `cleans a deleted budget` | `CLEAN` |
| `does not rewrite cleared warnings` | the same `xmin::text` after a second run, which returns 0 |
| `works through more imports than one batch` | 3 imports, all `CLEAN` |
| `skips an import another transaction holds` | resolves without waiting; the next run clears it |
| `logs counts only` (existing) | add `DIRTY` to both imports: no argument contains its text |

- [ ] **Step 2: Run them.** `E2E "bank-import|retention"`. Expected: FAIL.
- [ ] **Step 3: Implement.** `cancel` replaces the assignment of `status` with one raw `update bank_imports i set status = 'cancelled', warnings = ${clearedWarnings('i')} where i.id = ?` in `tx`'s transaction, so the rule stays one. `CANCEL_ABANDONED_IMPORTS` sets `warnings` the same way. The new job has the lock `bank-warnings`, the cutoff `bankTextDays`, the shape of `SCRUB_BANK_TEXT`: `status = 'confirmed' and confirmed_at < ? and i.warnings is distinct from ${clearedWarnings('i')}`, `for no key update skip locked`. Call it in `runScheduled` as `bank import warning(s)`.
- [ ] **Step 4: Document.** The README retention table and `.env.example`: `BANK_TRANSACTION_RAW_RETENTION_DAYS` also erases the text of unread rows in `bank_imports.warnings`; so does cancelling. Update the comment of `RetentionService`.
- [ ] **Step 5: Run the command of step 2 again.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(retention): erase the text of statement warnings (HAN-78)`

---

### Task 5: The preview

**Files:**
- Create: `src/modules/bank-import/dto/bank-import-preview.dto.ts`, `src/modules/bank-import/bank-import-preview.ts`, `src/modules/bank-import/bank-import-preview.service.ts`
- Modify: `src/modules/bank-import/bank-import.controller.ts`, `src/modules/bank-import/bank-import.module.ts` (imports `MarketModule`), `src/modules/bank-import/decorators/api-responses.decorator.ts`, `src/modules/market/market-names.ts`, `src/modules/market/market.service.ts`
- Test: `src/modules/bank-import/bank-import-preview.spec.ts`, `test/bank-import-preview.e2e-spec.ts`, the existing tests of `findByNames`

**Interfaces:**
- Consumes: `BankImport.warnings`, nullable `bank` (Task 3); `toCents`, `fromCents` (Task 1).
- Produces: `MarketService.findByNames` values gain `name: string`, the market's own name (`m.name` in `LOOKUP`), and:

```ts
export class PreviewTotalsDto { count!: number; sum_out!: string; sum_in!: string }
export class PreviewCategoryDto { category_id!: string; sub_category_id!: string | null; source!: MarketCategorySource }
export class PreviewRowDto {
  id!: string; type!: BankTransactionType;
  operation_date!: string; booking_date!: string | null;
  amount!: string; currency!: Currency;
  original_amount!: string | null; original_currency!: Currency | null;
  merchant!: string; category!: PreviewCategoryDto | null; candidate_bill!: null;
}
export class PreviewGroupDto extends PreviewTotalsDto { rows!: PreviewRowDto[] }
export class PreviewTypeTotalsDto extends PreviewTotalsDto { type!: BankTransactionType }
export class SkippedPreviewGroupDto extends PreviewGroupDto { by_type!: PreviewTypeTotalsDto[] }
export class PreviewGroupsDto {
  new!: PreviewGroupDto; linked!: PreviewGroupDto; maybe_linked!: PreviewGroupDto;
  already_imported!: PreviewGroupDto; skipped!: SkippedPreviewGroupDto;
}
export class StatementWarningDto { kind!: StatementWarning['kind']; page?: number; text?: string; total?: StatementTotal; expected?: string; actual?: string }
export class BankImportPreviewDto extends BankImportDto {
  currency!: Currency | null; warnings!: StatementWarningDto[]; groups!: PreviewGroupsDto;
}

// bank-import-preview.ts, pure
export type KnownShops = Awaited<ReturnType<MarketService['findByNames']>>;
export function toPreviewGroups(rows: BankTransaction[], shops: KnownShops): PreviewGroupsDto

// bank-import-preview.service.ts
get(householdId: string, importId: string): Promise<BankImportPreviewDto>
```

- [ ] **Step 1: Write the failing unit tests:**

| Test | Assertion |
|---|---|
| `answers all five groups for no rows` | each `{ count: 0, sum_out: '0.00', sum_in: '0.00', rows: [] }`, `skipped.by_type` is `[]` |
| `sums both directions apart` | skipped transfers `-0.05`, `-60000.00` and `+90000.10`: `sum_out: '-60000.05'`, `sum_in: '90000.10'` |
| `keeps cents of large sums` | two rows of `-90071992547409.93`: `sum_out: '-180143985094819.86'` |
| `splits skipped rows by type` | transfer, income, transfer: two entries in the order of `BankTransactionType`, none for absent types |
| `puts skipped_by_user among skipped` | count 1 |
| `keeps the order of the statement` | the ids of `rows` |
| `names a known shop as the household does` | expense `LINELLA 222` with a shop named `Линелла` and a category: `merchant: 'Линелла'`, `category` equal |
| `cleans the name of an unknown shop` | `LINELLA 222` → `Linella`, `category: null` |
| `falls back to the bank's text` | an expense `***`, which has no word: `merchant: '***'` |
| `shows the bank's text of a %s` (the other four types) | unchanged `merchant`, `category: null` |

- [ ] **Step 2: Write the failing e2e tests.** Imports and rows are inserted with SQL, as in `test/bank-imports.e2e-spec.ts`: a pending import answers 200 with the head of the list entry, `currency: 'MDL'`, its warnings as stored, and an exact row (`toEqual`, so neither the fingerprint nor the balance leaks); without rows `currency` is `null` and all groups are empty; each other status gives 409 `{ statusCode, message, reason: 'not_pending', status }`; an import of another household of the user 404; an outsider 403; no token 401; a malformed id 400.
- [ ] **Step 3: Run them.** `npm test -- bank-import-preview`, `E2E "bank-import-preview|market"`. Expected: FAIL.
- [ ] **Step 4: Implement.** Groups come from a `Record<BankTransactionStatus, keyof PreviewGroupsDto>` (`created` and `linked` go to `linked`; a pending import has neither). The service loads the import with `created_by` and its rows by `row_index`, and calls `findByNames` once, with the distinct names of expenses. Route `@Get(':id/preview')`. Swagger: every field, sums as «signed, in the currency of the account», the 409 with a DTO of its own.
- [ ] **Step 5: Run the commands of step 3 again, and `npm run arch`.** Expected: PASS, no cycle.
- [ ] **Step 6: Commit** `feat(bank-import): preview of a statement (HAN-78)`

---

### Task 6: The upload

**Files:**
- Create: `src/modules/bank-import/bank-import-upload.service.ts`, `src/modules/bank-import/dto/bank-import-upload-errors.dto.ts`
- Modify: `src/modules/bank-import/bank-import.controller.ts`, `src/modules/bank-import/bank-import.module.ts`, `src/modules/bank-import/decorators/api-responses.decorator.ts`, `README.md`
- Test: `src/modules/bank-import/bank-import-upload.int-spec.ts`, `test/bank-import-upload.e2e-spec.ts`

**Interfaces:**
- Consumes: `StatementParser.parse(file)` (Task 2); `create`, `finishParsing`, `markFailed` (Task 3); `BankImportPreviewService.get` (Task 5); `classifyOperation`, `initialStatus`, `fingerprintRows`, `BankTransactionDedupService.markAlreadyImported`.
- Produces:

```ts
upload(args: { householdId: string; userId: string; file: Buffer }): Promise<BankImportPreviewDto>
```

- [ ] **Step 1: Write the failing int tests.** The service is built by hand with a fake `StatementParser`; the data is committed and removed in `afterAll`. `state(id)` is status, error code, bank, warnings and row count.

| Test | Fake parser | Assertion |
|---|---|---|
| `saves rows and warnings` | two operations, one warning | rows with `row_index` 0 and 1, `type`, `status`, `fingerprint`, the bank, the warning |
| `fails the import when the reading process dies` | rejects with `Error('P2P IVAN')` | 500; `failed`, `internal_error`, null bank, 0 rows; neither the body nor any `Logger` call contains `IVAN` |
| `fails it when the rows cannot be saved` | an operation with `amount: '0.00'` and `raw_merchant: 'P2P IVAN'` | the same, and `warnings` is `[]` |
| `keeps the bank of a statement it could not parse` | `StatementReadError` `parse_failed`, `maib` | 422 `{ statusCode: 422, message, reason: 'parse_failed', import_id }`; `failed`, `maib` |
| `drops the result of a cancelled import` | cancels the import, then returns operations and a warning | 409 `not_pending`; `cancelled`, 0 rows, `[]` |
| `reads one file at a time` | waits for a signal | the second upload is 503 `reason: 'busy'` and creates no import; after the first ends, whether read or failed, a third works |

- [ ] **Step 2: Write the failing e2e tests** with the real process and `.attach('file', …)`; `resetThrottling` before each. `JUNE` is the PDF of June to November.

| Test | Assertion |
|---|---|
| `answers with the preview` | 201; `status: 'pending'`, `bank: 'maib'`, `currency: 'MDL'`, `warnings: []`; the numbers below; `GET …/preview` equals the answer |
| `takes a parsed purchase for an expense` | `new` holds a row `{ operation_date: '2026-09-22', amount: '-87.58', type: 'expense', merchant: 'Linella' }` (printed `LINELLA 222`) |
| `keeps the amount in the currency of the purchase` | `new` holds a row `{ operation_date: '2026-07-05', amount: '-354.72', original_amount: '-17.37', original_currency: 'EUR' }` |
| `refuses the same file` | 409 `file_already_imported`, `import_id` and `status` of the first; one import in the list |
| `recognizes an overlapping statement` | confirm the first by SQL and delete its rows from `2026-09-01` on; upload `JUNE` with `\n% again\n` appended (another hash, the same content): `already_imported` 182 (`-118568.12`, `118914.65`), `new` 213 (`-115064.45`, `0.00`), `skipped` 25 |
| `does not match a pending statement` | the same without confirming: `already_imported` 0 |
| `keeps a foreign PDF as a failed import` | a `pdf-lib` page `Invoice 42`: 422 `unsupported_file`; the list has `import_id` with `failed`, `bank: null`, `total: 0`; the same file again is 422 with another id |
| `refuses a file over 5 MB` | `MAX_STATEMENT_BYTES + 1` bytes: 413, no import |
| `needs one file in the field "file"` | no file, the field `image`, two files: 400, no import |
| `has a limit of its own` | the 11th request of a minute is 429, while `GET` still answers 200 |
| `lets only members in` | no token 401, an outsider 403, no import; the file of one household is accepted in another |

| June to November | count | `sum_out` | `sum_in` |
|---|---|---|---|
| `new` | 366 | `-193787.07` | `0.00` |
| `skipped` | 54 | `-72259.50` | `266043.65` |
| `income` | 4 | `0.00` | `607.65` |
| `transfer` | 48 | `-67254.50` | `264936.00` |
| `cash_withdrawal` | 1 | `-5005.00` | `0.00` |
| `refund` | 1 | `0.00` | `500.00` |

- [ ] **Step 3: Run them.** `E2E bank-import-upload`. Expected: FAIL.
- [ ] **Step 4: Implement the service.** In this order: take the only slot, or throw `HttpExceptionWithHeaders` 503 with `Retry-After: 5`; `create` with the sha256; parse; one transaction with `finishParsing` first, then the rows, then `markAlreadyImported`; the preview. Release the slot in `finally`. Any error after `create` ends in `markFailed`, called once the transaction has rolled back (its comment says why): `StatementReadError` gives its code, its bank and 422; anything else `internal_error`, null bank, and an `InternalServerErrorException` with a fixed message and no `cause`. Log the import id, the error's class and its `code` only: a driver message may carry the row. If `markFailed` itself fails, log that the same way and still answer 500. When `finishParsing` returns false, save nothing: the preview then answers 409.
- [ ] **Step 5: Implement the route.** `@Post()`, `@Throttle({ default: { limit: 10, ttl: 60_000 } })`, `FileInterceptor('file', { limits: { fileSize: MAX_STATEMENT_BYTES, files: 1, fields: 0 } })`, `ParseFilePipe`, `@ApiConsumes('multipart/form-data')` and a body schema as in `parse-photo`. Swagger lists 201 and every error of the spec's table, 409, 422 and 503 with DTOs.
- [ ] **Step 6: Document** in `README.md`: both routes in the table; under it the 5 MB, maib only, the reading limits and one file at a time, what 422 leaves in the list, and that `bank` is null for an unknown file.
- [ ] **Step 7: Run the command of step 3 again.** Expected: PASS.
- [ ] **Step 8: Run every check:** `npm run verify`, `E2E` with no pattern, `MIGRATIONS_BASE=origin/dev npm run migrations:lint`, and step 7 of Task 2 once more. Expected: all pass. If `npm run dup` goes over its threshold, remove the repetition or report it; do not raise it.
- [ ] **Step 9: Commit** `feat(bank-import): upload a statement and get its preview (HAN-78)`, then `docker stop han78_postgres`.
