# HAN-277 Copy Bank Imports Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a shared budget is deleted, each member's copy also holds its confirmed bank imports, so the same or an overlapping statement adds nothing twice.

**Architecture:** `household-copy.ts` already copies tables with `insert … select` through old id → new id maps filled in one statement. `bank_imports` and `bank_transactions` join it as two more mapped tables; the status change and the cleared fields are SQL expressions in their `remap`.

**Tech Stack:** TypeScript, MikroORM 7 (raw SQL), PostgreSQL, Jest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-24-han-277-copy-bank-imports-design.md`

## Global Constraints

- Only `confirmed` imports are copied, with all their rows in any status.
- `bill_id` → the copy's bill, else `null`. `duplicate_of_id` → the copy's row, else `null`.
- `created` / `linked` whose bill is not in the copy → `skipped_by_user`; any other status is kept.
- `raw_description` and `balance_after` → `null`; `raw_merchant` is kept for `expense`, else `''`.
- Everything else is copied as is, including `file_sha256`, `fingerprint`, `created_by_user_id`, `created_at`, `confirmed_at`.
- No migration, no endpoint, no new lock.
- No `eslint-disable`, `@ts-ignore`, `as any`, and no change to lint, knip, jscpd or tsconfig settings.

## Review Focus

1. **A bill moved to another budget:** the copy's row must not point at that foreign bill, nor stay `created`.
2. **A row still `created` or `linked` to a deleted bill** (deleted before HAN-68): same treatment.
3. **An original in an import that is not copied:** the row stays `already_imported` with a null link; the copy must not fail on the foreign key.
4. **A transfer that names a person:** the name must be in no column of the copy.
5. **The next statement in the copy:** its repeated row must be recognized against the copy's row, not the deleted budget's.

All five are pinned in Task 1.

---

### Task 1: Imports and their rows in the copy

**Files:**
- Modify: `src/modules/household/household-copy-columns.ts`
- Modify: `src/modules/household/household-copy.ts`
- Modify: `README.md` (the `BankImport` paragraph)
- Test: `src/modules/household/household-copy.int-spec.ts`

**Interfaces:**
- Consumes: `BankTransactionDedupService.markAlreadyImported(tx: EntityManager, importId: string): Promise<number>` from `../bank-import` (test only; `EntityManager` of `@mikro-orm/postgresql`).
- Produces: `CopiedTable` gains `'bank_imports' | 'bank_transactions'`. The signatures of `buildCopyMaps` and `copyHouseholdForMember` do not change.

- [ ] **Step 1: Seed statements in the spec**

Add raw-SQL helpers next to `bill` and `line`:

- `bankImport(h: string, status: string, by?: string): Promise<string>`: `maib`, `pdf`, a random 64-character hex `file_sha256`, `created_at` `2026-12-01T09:00:00Z`; `confirmed_at` `2026-12-01T10:00:00Z` only for `confirmed`; `error_code` `parse_failed` only for `failed`.
- `bankRow(importId: string, h: string, rowIndex: number, row?: { status?, type?, merchant?, bill?, duplicateOf?, fingerprint? }): Promise<string>`: defaults `new`, `expense`, `LINELLA 222`, a random 64-character hex fingerprint; always `amount` `-10.00`, `MDL`, `operation_date` `2026-11-20`, `account_mask` `1234`, `raw_description` `private text`, `balance_after` `99.00`.

Extend `seedRichHousehold`. `moved` is a bill in a second household of user `a`:

| Import | `row_index` | Status | Type | Merchant | Link |
|---|---|---|---|---|---|
| first, `confirmed`, by `a` | 0 | `created` | `expense` | `LINELLA 222` | bill `c1` |
| | 1 | `linked` | `expense` | `LINELLA 222` | bill `c2` |
| | 2 | `created` | `expense` | `LINELLA 222` | bill `moved` |
| | 3 | `linked` | `expense` | `LINELLA 222` | bill `x` (deleted) |
| | 4 | `skipped` | `transfer` | `A2A ION POPESCU` | — |
| | 5 | `skipped_by_user` | `expense` | `LINELLA 222` | — |
| second, `confirmed` | 0 | `already_imported` | `expense` | `LINELLA 222` | duplicate of first/0 |
| | 1 | `already_imported` | `expense` | `LINELLA 222` | duplicate of the `pending` import's row |
| one each of `processing`, `pending`, `cancelled`, `failed` | 0 | `new` | `expense` | `LINELLA 222` | — |

Return the first import's id as `statement` in `Rich`. Extend `counts` and `ids` with both tables by `household_id`; `richCounts`: `bank_imports: 2`, `bank_transactions: 8`; the empty budget: `0` and `0`. The test `copies every row 1:1 with new ids` compares `before` with the source again, so it needs no change.

- [ ] **Step 2: Write the failing tests**

`it('copies confirmed imports')`: the copy's imports have the same `bank`, `format`, `file_sha256`, `status`, `error_code`, `created_by_user_id`, `created_at`, `confirmed_at` as the source's `confirmed` ones, and there are 2.

`it('remaps statement rows inside the copy')`: join the copy's first import by `file_sha256`; with `c1` and `c2` being the copy's bills (found by market, as in `remaps links inside the copy`), its rows by `row_index` are

```ts
[
  { status: 'created', bill_id: c1, raw_merchant: 'LINELLA 222' },
  { status: 'linked', bill_id: c2, raw_merchant: 'LINELLA 222' },
  { status: 'skipped_by_user', bill_id: null, raw_merchant: 'LINELLA 222' },
  { status: 'skipped_by_user', bill_id: null, raw_merchant: 'LINELLA 222' },
  { status: 'skipped', bill_id: null, raw_merchant: '' },
  { status: 'skipped_by_user', bill_id: null, raw_merchant: 'LINELLA 222' },
]
```

The second import's rows are both `already_imported`; `duplicate_of_id` is the copy's first/0 for row 0 and `null` for row 1. For the first import, `fingerprint`, `account_mask`, `amount`, `currency`, `operation_date` and `type` by `row_index` equal the source's.

`it('leaves private text and balances out of the copy')`: no row of the copy has a non-null `raw_description` or `balance_after`; `row_to_json(t)::text` of no row contains `POPESCU` or `private text`; the source's 6 rows of `statement` still have all three fields.

`it('recognizes a copied transaction in the next statement')`: in the copy, insert a `pending` import with two `new` rows, one with the fingerprint of source first/0 and one with that of source first/2 (its bill was moved). `markAlreadyImported` in `orm.em.fork().transactional(…)` returns `2`; both rows become `already_imported`, and their `duplicate_of_id` are the copy's rows 0 and 2.

- [ ] **Step 3: Run them to see them fail**

Run: `npm run test:e2e -- household-copy`
Expected: type errors for the missing keys or, once `CopiedTable` is extended, 0 instead of 2 imports.

- [ ] **Step 4: List the columns**

In `household-copy-columns.ts` add both tables to `CopiedTable` and every column of each to `COPIED_COLUMNS`; `COPIED_COLUMNS matches the schema` checks the list.

- [ ] **Step 5: Copy the tables**

In `household-copy.ts`:

- `MAPPED` and `COPY_ORDER`: add `bank_imports`, then `bank_transactions`, after `bills` and, in `COPY_ORDER`, at the end.
- `FILL_MAPS`: two more CTEs, imports `where household_id = ? and status = 'confirmed'` and the rows of those imports. Pass the source id once per placeholder in `buildCopyMaps`.
- `TABLE_COPIES.bank_imports`: `id` and `household_id` remapped.
- `TABLE_COPIES.bank_transactions`: inner joins to its own map and to the imports' map, left joins to `map_bills b` and to its own map again as `d` on `s.duplicate_of_id`. The remaps the spec fixes:

```ts
status: `case when s.status in ('created', 'linked') and b.new_id is null
  then 'skipped_by_user' else s.status end`,
raw_merchant: `case when s.type = 'expense' then s.raw_merchant else '' end`,
raw_description: 'null',
balance_after: 'null',
```

Say in comments why: a row that stays `created` without a bill would hold the unique index of HAN-67 forever; a transfer's text may name a person. Add imports to the doc comment of `buildCopyMaps`.

- [ ] **Step 6: Run the tests**

Run: `npm run test:e2e -- household-copy`
Expected: PASS, the old tests included.

- [ ] **Step 7: Document**

Add to the `BankImport` paragraph of `README.md`: a member's copy of a deleted shared budget takes its confirmed imports, without descriptions, balances and the text of anything but spending.

- [ ] **Step 8: Run every check**

Run: `npm run verify && npm run test:e2e && npm run migration:drift`
Expected: all pass, no drift.

- [ ] **Step 9: Commit**

```bash
git add README.md src/modules/household/household-copy.ts src/modules/household/household-copy-columns.ts src/modules/household/household-copy.int-spec.ts
git commit -m "feat(household): a budget copy keeps its confirmed bank imports (HAN-277)"
```
