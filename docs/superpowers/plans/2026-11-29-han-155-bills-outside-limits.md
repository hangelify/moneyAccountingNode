# HAN-155 Bills Outside Limits Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `GET /households/:hid/bills/outside-limits` lists confirmed bills of a limit period that have a line outside limits, each with its `other_amount`, and an `other_total` equal to the report's `other_spent`.

**Architecture:** The rule "category has a limit in `[start, end)`" becomes one SQL fragment in the bill module, exported from `bill/index.ts`; `readLimits` of the limits report switches to it, and the new list uses it in a line predicate. The list reuses `listWhere` / `LIST_COLUMNS` / `toListItem` / `pageMeta` / `countBills` from HAN-149, adds the period bounds and an `EXISTS` on an outside line; contribution and total are computed like `readCategoryPage` / `readCategoryTotal`.

**Tech Stack:** NestJS 11 + MikroORM (raw SQL via `getConnection().execute`), class-validator DTOs, Jest int specs (`*.int-spec.ts`) and e2e specs on PostgreSQL.

**Spec:** `docs/superpowers/specs/2026-11-29-han-155-bills-outside-limits-design.md`

## Global Constraints

- Branch `feat/han-155-outside-limits` (exists, spec commit 7c62d8a). PR into `dev` with `Fixes HAN-155`.
- `bill` must not import from `category-limit`; `category-limit` imports only `../bill` (the barrel). `npm run arch` green.
- Limited in `[start, end)`: a `category_limits` row of the household, **any** `period_type`, `effective_from < end AND (effective_to IS NULL OR effective_to > start)`.
- Outside line: `category_id IS NULL` or its category is not limited in the period.
- Period: `start = limitPeriodStart(type, day)`, `end = limitPeriodEnd(type, day)`, `day = date ?? todayIsoDate(now)`. Period bounds `b.bill_date >= start AND b.bill_date < end` are added on top of `listWhere`; `date_from` / `date_to` narrow further; dates outside the period → empty 200.
- `other_total`: sum over `(category_id, sub_category_id)` groups of outside lines of `ROUND(SUM(l.amount * fx.factor), 2)`; lines without a rate are left out and counted in `unconverted_lines`. `other_amount`: `ROUND(SUM(outside lines) * fx.factor, 2)`, `null` without a rate.
- Response fields exactly: `data[]` (`BillListItemDto` + `other_amount: number | null`), `meta`, `period_type`, `start`, `end`, `other_total`, `household_currency`, `unconverted_lines`. Amounts are numbers.
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Gate: `npm run verify` and `npm run test:e2e` (Node 24: `~/.nvm/versions/node/v24.21.0`; one int/e2e spec: `npm run test:e2e -- <path>`).

## Review Focus

1. No `date` → the current period, the same one the report shows by default (Task 3 e2e: `start`/`end` equal the report's).
2. A limit version that starts at or after `end` does not make the category limited (Task 2: Home with a limit from 2026-11-01 is still outside in October).
3. `end` is exclusive: a bill on the first day of the next period is not in the list (Task 2: bill on 2026-11-01 not in October).
4. `include_duplicates=true` adds duplicates' outside lines to the list and the total (Task 2).
5. An empty period still answers `other_total: 0` with `household_currency`, `start`, `end` set (Task 2).

---

### Task 1: Shared "limited categories" SQL fragment

**Files:**
- Create: `src/modules/bill/limited-categories.ts`
- Modify: `src/modules/bill/index.ts` (export)
- Modify: `src/modules/category-limit/limit-report.queries.ts` (`readLimits`, the `limited` query)
- Test: `src/modules/category-limit/limit-report.int-spec.ts` (existing, unchanged; `other_spent` case at line ~607)

**Interfaces:**
- Produces:
  - `interface SqlFragment { sql: string; params: unknown[] }`
  - `limitedCategoryIdsSql(householdId: string, range: { start: string; end: string }): SqlFragment` — a `SELECT category_id FROM category_limits WHERE …` subquery (rows may repeat), params `[householdId, end, start]`.
  - `outsideLimitsLine(line: string, householdId: string, range: { start: string; end: string }): SqlFragment` — `(${line}.category_id IS NULL OR ${line}.category_id NOT IN (<limitedCategoryIdsSql>))`. `category_limits.category_id` is `NOT NULL`, so `NOT IN` is safe. `line` is a code constant alias, never input.
  - Both exported from `src/modules/bill/index.ts`.

- [ ] **Step 1: Run the report int spec to record the baseline**

Run: `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts`
Expected: PASS (all cases).

- [ ] **Step 2: Implement `limited-categories.ts` and export both functions from `bill/index.ts`**

Header comment: the one definition of "category with a limit in the period", shared by the limits report and the outside-limits list (HAN-155).

- [ ] **Step 3: Switch `readLimits` to the fragment**

The `limited` query becomes `SELECT DISTINCT category_id FROM (${f.sql}) l` with `f.params`, `f = limitedCategoryIdsSql(householdId, { start, end })`, imported from `'../bill'`. Nothing else in `readLimits` changes.

- [ ] **Step 4: Run the report spec and the architecture check**

Run: `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts && npm run arch && npm run knip`
Expected: PASS, no violations. (`outsideLimitsLine` is unused until Task 2; if knip flags it, do Steps 2–3 here and export `outsideLimitsLine` in Task 2.)

- [ ] **Step 5: Commit**

```bash
git add src/modules/bill/limited-categories.ts src/modules/bill/index.ts src/modules/category-limit/limit-report.queries.ts
git commit -m "refactor(limits): share the limited-categories SQL with the bill module (HAN-155)"
```

---

### Task 2: Outside-limits list — DTOs, queries, service

**Files:**
- Create: `src/modules/bill/dto/outside-limits-query.dto.ts`
- Create: `src/modules/bill/dto/bills-outside-limits-response.dto.ts`
- Create: `src/modules/bill/bill-outside-limits.queries.ts`
- Modify: `src/modules/bill/bill-crud.service.ts` (new method next to `listBillsByCategory`)
- Test: `src/modules/bill/bill-outside-limits.int-spec.ts` (setup copied from `bill-by-category.int-spec.ts`: same module, `StubProvider`, `RATES = { '2026-10-01': { EUR: 20.0, USD: 18.0 } }`, `SOURCE = 'TEST-BOL'`; `afterAll` also deletes `category_limits` of the households)

**Interfaces:**
- Consumes: `outsideLimitsLine`, `SqlFragment` (Task 1, import from `./limited-categories`); `listWhere`, `listPage`, `LIST_COLUMNS`, `ListRow`, `ListWhere`, `toListItem`, `pageMeta` (`bill-list-query.ts`); `countBills` (`bill-by-category.queries.ts`); `householdConversionJoin`; `limitPeriodStart`, `limitPeriodEnd` (`common/utils/period-range`); `todayIsoDate`.
- Produces:
  - `class OutsideLimitsQueryDto extends ListBillsQueryDto { period_type!: LimitPeriodType /* @IsEnum */; date?: string /* @IsOptional @IsCalendarDate */ }` — Swagger texts as in `LimitReportQueryDto`.
  - `class BillOutsideLimitsItemDto extends BillListItemDto { other_amount!: number | null }`; `class BillsOutsideLimitsResponseDto { data; meta; period_type; start; end; other_total; household_currency; unconverted_lines }` with `@ApiProperty` descriptions (`end` documented as exclusive).
  - In `bill-outside-limits.queries.ts`, `scope = { householdId, start, end }` for the line predicate:
    - `withOutsideLine(w: ListWhere, scope): ListWhere` — adds the period bounds and `EXISTS (SELECT 1 FROM bill_sub_categories o WHERE o.bill_id = b.id AND <outsideLimitsLine('o', …)>)`.
    - `readOtherTotal(conn, scope & { source }, w): Promise<{ total: number; unconverted_lines: number }>` — as `readCategoryTotal`, joining lines `l` with `outsideLimitsLine('l', …)`, `GROUP BY l.category_id, l.sub_category_id`.
    - `readOtherPage(conn, scope & { source; itemTolerance; limit; offset }, w): Promise<(ListRow & { other_amount: string | null })[]>` — as `readCategoryPage`, `sum(amount) FILTER (WHERE <outsideLimitsLine('bill_sub_categories', …)>) AS outside`, `ROUND(i.outside * fx.factor, 2)::text AS other_amount`.
    - `readHouseholdCurrency(conn, householdId): Promise<Currency>`.
  - `BillCrudService.listBillsOutsideLimits(householdId: string, query: OutsideLimitsQueryDto, now: Date = new Date()): Promise<BillsOutsideLimitsResponseDto>`.

Fixture (household EUR; categories Food, Home, Travel, Gifts; `limit(cat, type, from, to)` inserts into `category_limits` with `amount 100, currency 'EUR'`):
- Food: MONTHLY from `2026-09-01`, open. Travel: QUARTERLY from `2026-10-01`, open. Gifts: MONTHLY `2026-09-01` → `2026-11-01`. Home: MONTHLY from `2026-11-01`, open.
- `o1` 2026-10-05 `[Food 30, Home 50]`; `o2` 2026-10-06 `[null 7.5]`; `o3` 2026-10-07 `[Food 20]`; `o4` 2026-10-08 `[Travel 15]`; `o5` 2026-10-09 `[Home 10]` HUF; `o6` 2026-10-10 `[Home 9]` duplicate of `o1`; `o7` 2026-10-11 `[Home 4]` deleted; `o8` 2026-11-01 `[null 3]`; `g1` 2026-12-10 `[Gifts 6]`.
- `bill()` helper's line type allows a `null` category.

- [ ] **Step 1: Write the failing int spec**

`const list = (q: Partial<OutsideLimitsQueryDto>) => crud.listBillsOutsideLimits(hid, { period_type: LimitPeriodType.MONTHLY, date: '2026-10-15', ...q } as OutsideLimitsQueryDto);`

- `lists October bills with an outside line, whole, with the outside contribution`: ids `[o5, o2, o1]`; `o1` `total_amount 80`, `other_amount 50`; `o2` `other_amount 7.5`; `period_type 'MONTHLY'`, `start '2026-10-01'`, `end '2026-11-01'`, `household_currency 'EUR'`.
- `a line without a category is outside`: `o2` listed. `a category whose limit starts after the period is outside`: `o1` listed with Home's 50 (Home's limit starts 2026-11-01 = `end`). `a limited category alone is not outside`: `o3` absent.
- `a category with a limit of another type is not outside`: `o4` (Travel, QUARTERLY) not in the MONTHLY October ids.
- `a limit ending mid-period makes the category limited for the whole period`: QUARTERLY, `date '2026-10-15'` → `g1` not in ids (Gifts' MONTHLY version overlaps Q4); MONTHLY `date '2026-12-15'` → ids `[g1]`, `other_total 6`.
- `total of converted outside lines; without a rate null and counted`: October `other_total 57.5`, `unconverted_lines 1`; `o5` `other_amount null`.
- `duplicates and deleted bills are excluded; include_duplicates adds duplicates`: `o6`, `o7` absent; with `include_duplicates: true` ids contain `o6`, `other_total 66.5`.
- `end is exclusive`: `o8` not in October; MONTHLY `date '2026-11-15'` contains `o8`.
- `date_from / date_to narrow the period`: `date_from '2026-10-06'` → ids `[o5, o2]`, `other_total 7.5`; `date_from '2026-12-01'` → `data []`, `meta.total 0`, `other_total 0`, `household_currency 'EUR'`, `start '2026-10-01'`.
- `date_from after date_to → 400`: rejects with `BadRequestException`.
- `defaults date to today`: `crud.listBillsOutsideLimits(hid, { period_type: MONTHLY } as OutsideLimitsQueryDto, new Date('2026-10-20T12:00:00Z'))` → `start '2026-10-01'`.
- `ignores another household`: a bill `[null 5]` in `otherHid` in October is not listed and not in the total.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm run test:e2e -- src/modules/bill/bill-outside-limits.int-spec.ts`
Expected: FAIL — `listBillsOutsideLimits` is not a function / module not found.

- [ ] **Step 3: Implement the DTOs, `bill-outside-limits.queries.ts` and `listBillsOutsideLimits`**

Service order: `listWhere` (400 check) → period → `withOutsideLine` → `Promise.all([countBills, readOtherTotal, readOtherPage, readHouseholdCurrency])` → map rows with `toListItem` + `other_amount: numberOrNull(...)`.

- [ ] **Step 4: Run the spec and the by-category spec**

Run: `npm run test:e2e -- src/modules/bill/bill-outside-limits.int-spec.ts src/modules/bill/bill-by-category.int-spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/modules/bill/dto/outside-limits-query.dto.ts src/modules/bill/dto/bills-outside-limits-response.dto.ts src/modules/bill/bill-outside-limits.queries.ts src/modules/bill/bill-crud.service.ts src/modules/bill/bill-outside-limits.int-spec.ts src/modules/bill/limited-categories.ts src/modules/bill/index.ts
git commit -m "feat(bills): list bills outside limits with contribution and total (HAN-155)"
```

---

### Task 3: Route, Swagger, e2e

**Files:**
- Modify: `src/modules/bill/bill.controller.ts` (after `by-category/:categoryId`, before `drafts` and `:id`)
- Modify: `src/modules/bill/dto/api-responses.decorator.ts` (`ApiBillsOutsideLimitsResponses`)
- Modify: `src/modules/bill/bill.controller.spec.ts` if it asserts the controller's methods/delegation (mirror the `listBillsByCategory` case)
- Test: `test/bills-outside-limits.e2e-spec.ts` (helpers as in `test/bills-by-category.e2e-spec.ts`)

**Interfaces:**
- Consumes: `BillCrudService.listBillsOutsideLimits`, `OutsideLimitsQueryDto`, `BillsOutsideLimitsResponseDto` (Task 2).
- Produces: `@Get('outside-limits') listBillsOutsideLimits(@CurrentUser() _user, @CurrentHousehold() ctx, @Query() query: OutsideLimitsQueryDto)`; `ApiBillsOutsideLimitsResponses()` with 200 (type `BillsOutsideLimitsResponseDto`), 400 (`period_type` missing or invalid, invalid `date` or filters, `date_from` after `date_to`), 401, 403.

Fixture: user with categories Food and Home; Food gets a MONTHLY limit via `POST category-limits`; bills today `[Food 30, Home 50]`, `[Home 12.34]`, `[Food 5]`.

- [ ] **Step 1: Write the failing e2e spec**

- `lists bills outside limits with contribution and total`: `?period_type=MONTHLY` → `meta.total 2`, mixed bill `other_amount 50`, `other_total 62.34`, `household_currency 'EUR'`, `unconverted_lines 0`.
- `the total equals the report's other_spent for the same period`: report `?period_type=MONTHLY` and list `?period_type=MONTHLY` → `other_total === report.other_spent`, `start === report.start`, `end === report.end`.
- `rejects invalid input with 400`: no `period_type`; `period_type=WEEKLY`; `date=2026-13-01`; `date_from=2026-03-02&date_to=2026-03-01`.
- `forbids another household's list` (403), `requires a token` (401).
- `leaves GET /bills/:id working`.
- `is documented in Swagger`: path `/households/{hid}/bills/outside-limits` GET has parameters containing `period_type`, `date`, `date_from`, `page`; schemas contain `BillsOutsideLimitsResponseDto`.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm run test:e2e -- test/bills-outside-limits.e2e-spec.ts`
Expected: FAIL — 404 / 400 from `GET /bills/:id` (route not declared).

- [ ] **Step 3: Add the route and `ApiBillsOutsideLimitsResponses`**

`@ApiOperation` summary: "List confirmed bills of a limit period with a line outside limits (no category, or a category without a limit in the period), each with that contribution, and the total, equal to other_spent of the limits report (same filters as GET /bills)."

- [ ] **Step 4: Run the e2e spec**

Run: `npm run test:e2e -- test/bills-outside-limits.e2e-spec.ts test/bills-by-category.e2e-spec.ts`
Expected: PASS.

- [ ] **Step 5: Full gate**

Run: `npm run verify && npm run test:e2e`
Expected: all green.

- [ ] **Step 6: Commit**

```bash
git add src/modules/bill/bill.controller.ts src/modules/bill/dto/api-responses.decorator.ts test/bills-outside-limits.e2e-spec.ts
git commit -m "feat(bills): GET /bills/outside-limits endpoint (HAN-155)"
```
