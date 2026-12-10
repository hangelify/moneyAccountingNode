# HAN-177 [S] Batch item bill status — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each batch item in `GET bill-batches/:id` and in `item.done` / `item.failed` SSE events tells what became of its bill (`bill_status`) and whether a draft looks like an already confirmed bill (`possible_duplicate`).

**Architecture:** `getBatch` already populates `items.bill`; it maps the bill to `bill_status` and asks `BillDuplicatesService` for candidates of draft bills on every read (nothing stored). The look-alike rule for a single bill moves from `BillCrudService.candidatesOf` into `BillDuplicatesService.candidatesForBill` so the bill detail and the batch share it. The processor adds the two fields to its item events.

**Tech Stack:** NestJS, MikroORM (PostgreSQL), BullMQ, Redis pub/sub, Jest (unit / `*.int-spec.ts` / e2e).

**Spec:** `docs/superpowers/specs/2026-12-09-batch-bell-bill-status-design.md`

**Branch:** `fix/han-177-batch-bill-status` from `dev`. The spec and this plan are committed in the branch's first commit.

## Global Constraints

- `bill_status`: `'draft' | 'confirmed' | 'duplicate' | 'failed' | 'discarded' | null`. `discarded` whenever the bill has `deleted_at` (whoever deleted it); `null` while the item has no bill.
- `possible_duplicate: boolean` — `true` only for a live `draft` bill with at least one candidate; `false` otherwise. Computed on read, never stored.
- Candidate rule identical to `possible_duplicates` of the bill detail (dismissed pairs excluded; fiscal-only when a draft/failed bill's date was inferred).
- The look-up never fails the request: on error log and answer `false` (as `candidatesOf` does today).
- No new SSE event types. No migration.

## Review Focus

1. **Retry of a failed item** soft-deletes the old failed bill → the old batch's row reads `discarded`. Accepted; pin it in Task 2 (`'a retried failed item reads discarded'`).
2. **Draft confirmed as a duplicate** → `bill_status: 'duplicate'`, `possible_duplicate: false`. Pin in Task 2.
3. **Pair dismissed via "Keep both"** → `possible_duplicate: false` on the next read. Pin in Task 2.
4. **Duplicate-photo items** (two items, same `bill_id`) both report the same status. Covered by mapping per item; pin in Task 2 int test with two items sharing a bill.
5. **Look-up error** must not turn `GET` into 500. Pin in Task 1 unit test (`candidatesForBill` swallows errors).

---

### Task 1: `BillDuplicatesService.candidatesForBill` (move from `BillCrudService`)

**Files:**
- Modify: `src/modules/bill/bill-duplicates.service.ts` (add method next to `probeOf`)
- Modify: `src/modules/bill/bill-crud.service.ts:838-868` (`candidatesOf` → delegate, then delete it)
- Modify: `src/modules/bill/bill.module.ts:71` (export `BillDuplicatesService`)
- Test: `src/modules/bill/bill-duplicates.service.spec.ts` (add a `describe('candidatesForBill')`)

**Interfaces:**
- Produces: `candidatesForBill(householdId: string, bill: Bill, opts?: { limit?: number }): Promise<PossibleDuplicateDto[]>` — never throws; `[]` on error (logged with the same message as today: `Looking up possible duplicates of bill ${bill.id} failed`).

- [ ] **Step 1: Failing unit tests** — with `findCandidates` spied:
  - `'asks fiscal ids only for a draft with an inferred date'` → `findCandidates` called with `(hid, probe, { excludeBillId: bill.id, fiscalOnly: true, limit: undefined })` for `status: DRAFT, bill_date_inferred: true`; `fiscalOnly: false` for a confirmed bill.
  - `'passes limit through'` → `{ limit: 1 }` reaches `findCandidates`.
  - `'answers [] when the look-up throws'` → `findCandidates` rejects → resolves `[]`.
- [ ] **Step 2:** `npm test -- bill-duplicates.service.spec` → FAIL (method missing).
- [ ] **Step 3:** Implement `candidatesForBill` with the body of `candidatesOf`; `BillCrudService.duplicateInfo` calls `this.duplicates.candidatesForBill(householdId, bill)`; remove `candidatesOf`; add `BillDuplicatesService` to `BillModule.exports`.
- [ ] **Step 4:** `npm test -- src/modules/bill` and `npm run test:e2e -- bill` (bill detail `possible_duplicates` e2e) → PASS.
- [ ] **Step 5:** Commit `refactor(bill): share the look-alike rule for one bill (HAN-177)`.

### Task 2: `bill_status` and `possible_duplicate` in `getBatch`

**Files:**
- Modify: `src/modules/bill/batch/dto/bill-batch-response.dto.ts` (`BillBatchItemDto`)
- Create: `src/types/batch-item-bill-status.enum.ts`
- Modify: `src/modules/bill/batch/bill-batch.service.ts` (constructor, `getBatch` at ~144-175; new public helper)
- Test: `src/modules/bill/batch/bill-batch.service.int-spec.ts` (`describe('getBatch')` at ~557), `test/bill-batch.e2e-spec.ts`

**Interfaces:**
- Consumes: `BillDuplicatesService.candidatesForBill` (Task 1).
- Produces:
  - `enum BatchItemBillStatus { DRAFT='draft', CONFIRMED='confirmed', DUPLICATE='duplicate', FAILED='failed', DISCARDED='discarded' }`.
  - `BillBatchItemDto.bill_status: BatchItemBillStatus | null` (`@ApiProperty({ enum, nullable: true, description: 'What became of the bill: discarded when it was deleted; null while queued or processing' })`).
  - `BillBatchItemDto.possible_duplicate: boolean` (`description: 'A draft that may be the same purchase as a confirmed bill; see possible_duplicates of the bill'`).
  - `BillBatchService.billStateOf(householdId: string, bill: Bill | null): Promise<{ bill_status: BatchItemBillStatus | null; possible_duplicate: boolean }>` — `deleted_at` → `discarded`; else `bill.status` mapped 1:1; `possible_duplicate` = `status === DRAFT && !deleted_at && (await candidatesForBill(hid, bill, { limit: 1 })).length > 0`.

- [ ] **Step 1: Failing int tests** in `describe('getBatch')`, each building a batch with one done item and asserting `items[0]` fields:
  - `'a queued item has bill_status null and no possible duplicate'` → `{ bill_status: null, possible_duplicate: false }`.
  - `'a draft reads draft'`, `'a confirmed bill reads confirmed'`, `'a failed item reads failed'`.
  - `'a deleted draft reads discarded'` (set `deleted_at`).
  - `'a retried failed item reads discarded'` (call `retry`, then `getBatch` of the old batch).
  - `'a draft with the fiscal ids of a confirmed bill is a possible duplicate'` → `possible_duplicate: true`.
  - `'a dismissed pair is not a possible duplicate'` (insert into `bill_duplicate_dismissals`) → `false`.
  - `'a draft confirmed as a duplicate reads duplicate'` → `{ bill_status: 'duplicate', possible_duplicate: false }`.
  - `'two items of one photo report the same bill state'`.
- [ ] **Step 2:** `npm run test:e2e -- bill-batch.service.int-spec` → FAIL.
- [ ] **Step 3:** Inject `BillDuplicatesService` into `BillBatchService`; populate `['items.bill', 'items.bill.market']`; implement `billStateOf`; in `getBatch` map items with `await Promise.all(...)` and spread `billStateOf(householdId, item.bill ?? null)`. Verify populate returns soft-deleted bills (no global `deleted_at` filter today — keep it that way).
- [ ] **Step 4:** Add to `test/bill-batch.e2e-spec.ts` an assertion on the existing `GET bill-batches/:id` after `batch.completed` (~line 398): every item has `bill_status: 'draft'` and `possible_duplicate: false`. Run int + `npm run test:e2e -- bill-batch` → PASS.
- [ ] **Step 5:** Commit `fix(bill-batch): items tell what became of their bill (HAN-177)`.

### Task 3: fields in `item.done` / `item.failed` events

**Files:**
- Modify: `src/modules/bill/batch/bill-events.types.ts` (`ItemEvent`)
- Modify: `src/modules/bill/batch/bill-photo.processor.ts:202-228` (`done`, `fail`)
- Modify: `src/modules/bill/batch/bill-batch.service.ts` (helper for the processor)
- Test: `src/modules/bill/batch/bill-photo.processor.spec.ts` (~171-210, ~407)

**Interfaces:**
- Consumes: `billStateOf` (Task 2).
- Produces: `ItemEvent.bill_status?: BatchItemBillStatus`, `ItemEvent.possible_duplicate?: boolean`; `BillBatchService.possibleDuplicateOf(householdId: string, billId: string): Promise<boolean>` (loads the bill with `market`, delegates to `billStateOf`; `false` when not found).

- [ ] **Step 1: Failing spec tests** — update `itemEvent('item.done', …)` expectations to include `bill_status: 'draft', possible_duplicate: false`; add `'item.done says possible_duplicate when the draft looks like a confirmed bill'` (mock `possibleDuplicateOf` → `true`); `item.failed` expectation gains `bill_status: 'failed'` (no `possible_duplicate`).
- [ ] **Step 2:** `npm test -- bill-photo.processor` → FAIL.
- [ ] **Step 3:** In `done` call `possibleDuplicateOf(item.householdId, billId)` after `markItemDone` returned `changed`; publish both fields. In `fail` add `bill_status: FAILED`. Sweeper-published `item.failed` (`bill-batch.service.ts` `sweepStaleItems`) gets `bill_status: 'failed'` too.
- [ ] **Step 4:** `npm test -- src/modules/bill/batch` + `npm run test:e2e -- bill-batch` → PASS; `npm run lint`, `npm run build` clean.
- [ ] **Step 5:** Commit `fix(bill-batch): item events carry the bill state (HAN-177)`.

### Task 4: PR

- [ ] Push, open PR to `dev` with `Part of HAN-177` (the issue is `[S+F]`; the front PR closes it). Comment the PR link in Linear.
