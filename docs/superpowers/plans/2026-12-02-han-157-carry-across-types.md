# HAN-157 Carry-over Across Period Types Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The limits report carries a category's balance across a change of limit period type when the periods meet end-to-start, exposes `carries_to` / `carried_from`, and a limit set after the old one expired starts from zero.

**Architecture:** The chain of periods stays a pure fold in `limit-report.ts`, generalised to walk back through versions of any type ("version in force on `s − 1`, whose period must end on `s`"). The report reads versions and stops of all types and fetches spending once per period type in the chain, so rounding stays per bucket of its own type. The write path gets one pure helper that decides the extra "do not carry over" mark.

**Tech Stack:** NestJS 11, MikroORM (raw SQL via `tx.getConnection().execute`), PostgreSQL, Jest (unit `*.spec.ts`, integration `*.int-spec.ts` via `test:e2e`), Node 24.

**Spec:** `docs/superpowers/specs/2026-12-02-han-157-carry-across-types-design.md` (read it first; rule sections «Предыдущий период цепочки», «Следующий период цепочки», «Следствия»). Background: `docs/superpowers/specs/2026-11-17-han-25-limits-report-design.md`.

## Global Constraints

- Branch `feat/han-157-carry-across-types` (already created, spec committed). PR to `dev` with `Fixes HAN-157`.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- All arithmetic in cents (`toCents` / `fromCents` in `limit-report.ts`), as today.
- Spending stays rounded per `(category_id, sub_category_id, bucket)` of **its own type** — never sum monthly-rounded rows into a quarter.
- No DB migration, no new DB constraint.
- `carries_to` ignores the "do not carry over" mark; `carried_from` is `null` at a chain start (no predecessor, overlap, or stopped predecessor).
- Same-type behaviour must not change: existing unit and int expectations stay, except (a) the new fields appear in full-object `toEqual`s, (b) «month → quarter switch per HAN-24» Q4 row: `carried_in: 300`, `limit: 1300`.
- Gates: `npm run verify` and `npm run test:e2e` green; int specs run as `npm run test:e2e -- src/modules/category-limit/<file>.int-spec.ts`.

## Review Focus

- Report of type T must not gain categories whose only T-version starts on `end` (read is now `effective_from <= end`) — covered in Task 1 (`omits a version starting on end`) and Task 2 (September row unaffected by a Q4 version).
- A monthly and a quarterly bucket with the same date (`2026-10-01`) must not mix — Task 1 `keeps buckets of different types apart`.
- Stops of another type with the same `period_start` must not cut the chain — Task 1 `ignores a stop of another type`.
- Multi-hop chains (month → quarter → year) and the year boundary — Task 1 `runs through several type changes`.
- Foreign-currency base limits on periods of the old type still convert and set `carry_incomplete` — Task 2 relies on unchanged `foreignBaseLimits`; add the int check in Task 2 step 1 (`seam with a USD line matches the spending breakdown`).

---

### Task 1: Pure chain across types

**Files:**
- Modify: `src/modules/category-limit/limit-report.ts`
- Test: `src/modules/category-limit/limit-report.spec.ts`

**Interfaces:**
- Produces (exported from `limit-report.ts`):
  - `ReportVersion` gains `period_type: LimitPeriodType`.
  - `CarryStop` gains `period_type: LimitPeriodType`.
  - `SpentRow` gains `period_type: LimitPeriodType`.
  - `interface LimitPeriodRef { period_type: LimitPeriodType; period_start: string }`.
  - `ChainPeriod` unchanged (`{ period_start, version }`; its type is `version.period_type`).
  - `chainPeriods(type, start, versions: ReportVersion[] /* all types */, stops: CarryStop[] /* all types */): Map<string, ChainPeriod[]>` — same signature; a key only for categories with a version **of `type`** in force on `start`.
  - `nextPeriod(period: ChainPeriod, versions: ReportVersion[] /* the category's, all types */): LimitPeriodRef | null`.
  - `LimitReportInput` gains `versions: ReportVersion[]` (all types, as read).
  - `LimitReportCategory` gains `carries_to: LimitPeriodRef | null`, `carried_from: LimitPeriodRef | null`.

- [ ] **Step 1: Update fixtures, then write the failing tests**

Fixture changes (no expectation changes): `version(id, category_id, amount, range, period_type = MONTHLY)`, `stop(category_id, period_start, period_type = MONTHLY)`, `spent(...)` rows get `period_type: MONTHLY`, `input()` passes `versions`. Full-object `toEqual`s on rows gain `carries_to` / `carried_from` (for FOOD open monthly: `carries_to: { period_type: MONTHLY, period_start: END }`, `carried_from: { period_type: MONTHLY, period_start: '2026-09-01' }`; at a chain start `carried_from: null`).

New tests (`M`, `Q`, `Y` = version helpers with that type):

```ts
describe('chainPeriods across types', () => {
  const m = version('v-m', 'food', '100', ['2026-01-01', '2026-10-01']);
  const q = version('v-q', 'food', '300', ['2026-10-01', null], QUARTERLY);

  it('month → quarter: carries the months into the quarter', () => {
    const chain = chainPeriods(QUARTERLY, '2026-10-01', [m, q], []).get('food');
    expect(starts(chain)).toEqual([...months(1, 9), '2026-10-01']);
    expect(chain?.map((p) => p.version.id)).toEqual([...Array(9).fill('v-m'), 'v-q']);
  });

  it('quarter → month mid-quarter: overlap breaks the chain', () => {
    const q1 = version('v-q', 'food', '300', ['2026-01-01', '2026-11-01'], QUARTERLY);
    const m1 = version('v-m', 'food', '100', ['2026-11-01', null]);
    expect(starts(chainPeriods(MONTHLY, '2026-11-01', [q1, m1], []).get('food'))).toEqual(['2026-11-01']);
    expect(starts(chainPeriods(QUARTERLY, '2026-10-01', [q1, m1], []).get('food')))
      .toEqual(['2026-01-01', '2026-04-01', '2026-07-01', '2026-10-01']);
  });

  it('quarter → month on the first day of a quarter: carries', () => {
    const q1 = version('v-q', 'food', '300', ['2026-01-01', '2027-01-01'], QUARTERLY);
    const m1 = version('v-m', 'food', '100', ['2027-01-01', null]);
    expect(starts(chainPeriods(MONTHLY, '2027-02-01', [q1, m1], []).get('food')))
      .toEqual(['2026-01-01', '2026-04-01', '2026-07-01', '2026-10-01', '2027-01-01', '2027-02-01']);
  });

  it('runs through several type changes', () => {
    const m1 = version('v-m', 'food', '100', ['2026-01-01', '2026-04-01']);
    const q1 = version('v-q', 'food', '300', ['2026-04-01', '2027-01-01'], QUARTERLY);
    const y1 = version('v-y', 'food', '1200', ['2027-01-01', null], YEARLY);
    expect(starts(chainPeriods(YEARLY, '2027-01-01', [m1, q1, y1], []).get('food')))
      .toEqual(['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01', '2026-07-01', '2026-10-01', '2027-01-01']);
  });

  it('a stop on the last period of the old type starts the new chain afresh', () => {
    expect(starts(chainPeriods(QUARTERLY, '2026-10-01', [m, q], [stop('food', '2026-09-01')]).get('food')))
      .toEqual(['2026-10-01']);
  });

  it('ignores a stop of another type on the same day', () => {
    expect(starts(chainPeriods(QUARTERLY, '2026-10-01', [m, q], [stop('food', '2026-07-01', QUARTERLY)]).get('food')))
      .toEqual([...months(1, 9), '2026-10-01']);
  });

  it('omits a version starting on end', () => {
    // Monthly report of September: the quarterly version from 10-01 is read but starts no chain.
    expect(starts(chainPeriods(MONTHLY, '2026-09-01', [m, q], []).get('food'))).toEqual(months(1, 9));
    expect(chainPeriods(QUARTERLY, '2026-07-01', [m, q], []).has('food')).toBe(false);
  });
});

describe('nextPeriod', () => {
  it('last month before a quarter → the quarter', () => {
    expect(nextPeriod({ period_start: '2026-09-01', version: m }, [m, q]))
      .toEqual({ period_type: QUARTERLY, period_start: '2026-10-01' });
  });
  it('quarter closed mid-period → null', () => { /* q1 closed 2026-11-01, Q4 2026-10-01 → null */ });
  it('quarter closed on its end → the month', () => { /* q1 to 2027-01-01, m1 from 2027-01-01 → { MONTHLY, '2027-01-01' } */ });
  it('open version → next period of its type', () => { /* FOOD, '2026-10-01' → { MONTHLY, '2026-11-01' } */ });
  it('removed limit → null', () => { /* version ['2026-01-01','2026-11-01'] alone, '2026-10-01' → null */ });
});
```

`buildLimitReport` tests (build inputs directly; `type: QUARTERLY, start: '2026-10-01', end: '2027-01-01'`, versions `[m, q]`, base limits `v-m|<month>` = `'100'` for months 1–9 and `v-q|2026-10-01` = `'300'`, monthly spent rows 100 for months 1–8):

- `carries the September debt into Q4`: September MONTHLY row `'110'`, QUARTERLY row bucket `2026-10-01` `'50'` → row `{ carried_in: -10, limit: 290, spent: 50, remaining: 240, carried_from: { period_type: MONTHLY, period_start: '2026-09-01' }, carries_to: { period_type: QUARTERLY, period_start: '2027-01-01' } }`.
- `keeps buckets of different types apart`: same plus a MONTHLY row bucket `2026-10-01` `'999'` → `spent: 50` unchanged.
- `other_spent counts buckets of the report type only`: a MONTHLY row for an unlimited category with bucket `2026-10-01` is not in `other_spent` of the quarterly report; its QUARTERLY row is.

- [ ] **Step 2: Run to verify they fail**

Run: `npx jest src/modules/category-limit/limit-report.spec.ts`
Expected: FAIL (type errors on `period_type`, `nextPeriod` missing).

- [ ] **Step 3: Implement in `limit-report.ts`**

- Predecessor of `(T, s)`: `u = own.find(v => covers(v, addDays(s, -1)))`; stop if none, or `limitPeriodEnd(u.period_type, s−1) !== s`, or stop key `(category, u.period_type, limitPeriodStart(u.period_type, s−1))`. Use `limitPeriodEnd` from `period-range`.
- Chain head: `own.find(v => v.period_type === type && covers(v, start))`.
- Stop keys and fact keys include the type: `` `${category}|${type}|${date}` ``.
- `foldChain` looks facts up by `(category, p.version.period_type, p.period_start)`; returns `carriedFrom` = second-to-last chain element as `LimitPeriodRef` or null.
- `nextPeriod` per spec: `v = period.version`, `e = limitPeriodEnd(v.period_type, period.period_start)`; null unless `covers(v, addDays(e, -1))`; `w = versions.find(x => covers(x, e))`; null if none; else `{ period_type: w.period_type, period_start: e }`.
- `buildLimitReport` groups `input.versions` by category for `nextPeriod`; `otherSpent` filters `period_type === input.type && bucket === input.start`.

- [ ] **Step 4: Run to verify they pass**

Run: `npx jest src/modules/category-limit/limit-report.spec.ts`
Expected: PASS, all old tests included. (Service/DTO won't type-check yet — that is Task 2; don't run `type-check` here.)

- [ ] **Step 5: Commit**

```bash
git add src/modules/category-limit/limit-report.ts src/modules/category-limit/limit-report.spec.ts
git commit -m "feat(limits): fold the carry chain across period types (HAN-157)"
```

---

### Task 2: Report reads all types; DTO fields

**Files:**
- Modify: `src/modules/category-limit/limit-report.queries.ts`, `src/modules/category-limit/limit-report.service.ts` (`report`, `readFacts`), `src/modules/category-limit/dto/limit-report.dto.ts`
- Test: `src/modules/category-limit/limit-report.int-spec.ts`

**Interfaces:**
- Consumes: Task 1 exports.
- Produces:
  - `VersionRow` (queries) includes `period_type`; `readLimits` returns versions of all types with `effective_from <= end`, stops of all types with `period_start <= start`.
  - `fetchSpent(tx, scope: { source; householdId; type }, range)` returns `SpentRow[]` tagged with `period_type: scope.type` (SQL unchanged; tag in JS or as a bound literal).
  - `class LimitPeriodRefDto implements LimitPeriodRef` with `@ApiProperty({ enum: LimitPeriodType })` `period_type` and `@ApiProperty({ format: 'date', example: '2026-10-01' })` `period_start`.
  - `LimitReportCategoryDto.carries_to` / `.carried_from`: `@ApiProperty({ type: LimitPeriodRefDto, nullable: true, description })` with the descriptions from the spec («API»).

- [ ] **Step 1: Write the failing int tests** (new `describe('across period types (HAN-157)')`; `upd(hid, cat, type, amount, day)` = `limits.update(hid, userId, cat, { period_type: type, amount }, at(day))`)

- `month → quarter carries a debt`: `limit(cat, MONTHLY, 100, '2026-09-05')`, bill `2026-09-10` 110, `upd(QUARTERLY, 300, '2026-11-15')`, bill `2026-10-10` 50 → `row(report(QUARTERLY,'2026-11-15'))` matches `{ base_limit: 300, carried_in: -10, limit: 290, spent: 50, remaining: 240, carried_from: { period_type: MONTHLY, period_start: '2026-09-01' } }`; `row(report(MONTHLY,'2026-09-15'))` has `carries_to: { period_type: QUARTERLY, period_start: '2026-10-01' }`.
- `month → quarter carries savings`: same with September 30 → Q4 `carried_in: 70`.
- `quarter → month mid-quarter breaks`: `limit(cat, QUARTERLY, 300, '2026-10-05')`, bill `2026-10-10` 100, `upd(MONTHLY, 100, '2026-11-15')` → Q4 row `carries_to: null`; November row `{ carried_in: 0, carried_from: null }`.
- `quarter → month on the first day of a quarter carries`: same limit and bill, `upd(MONTHLY, 100, '2027-01-01')` → January 2027 row `{ carried_in: 200, carried_from: { period_type: QUARTERLY, period_start: '2026-10-01' } }`; Q4 row `carries_to: { period_type: MONTHLY, period_start: '2027-01-01' }`.
- `a stop on the seam`: debt setup + `stop(hid, cat, MONTHLY, '2026-09-01')` → Q4 `{ carried_in: 0, carried_from: null }`; September `{ carry_over: false, carries_to: { period_type: QUARTERLY, period_start: '2026-10-01' } }`.
- `year → month`: `limit(cat, YEARLY, 1200, '2026-03-05')`, bill `2026-03-10` 200; mid-year `upd(MONTHLY, 100, '2026-11-15')` → November `{ carried_in: 0, carried_from: null }`, year row `carries_to: null`. In a fresh category, `upd(MONTHLY, 100, '2027-01-01')` → January 2027 `{ carried_in: 1000, carried_from: { period_type: YEARLY, period_start: '2026-01-01' } }`.
- `month → year`: `limit(cat, MONTHLY, 100, '2025-12-05')`, bill `2025-12-10` 40, `upd(YEARLY, 1200, '2026-11-15')` → year 2026 `{ carried_in: 60, carried_from: { period_type: MONTHLY, period_start: '2025-12-01' } }`; `report(MONTHLY, '2026-06-15').categories` is `[]`.
- `seam with a USD line matches the spending breakdown`: monthly limit from `2026-06-05`, USD bill on `2026-06-01` with lines in two sub-categories (10.01 each), `upd(QUARTERLY, 300, '2026-11-15')`, USD bill on `2026-11-13` (3.33 ×2). Q4 `spent` equals the breakdown total of the category over `[2026-10-01, 2027-01-01)` and `carry_incomplete: false`; follow the existing test «spent equals the spending breakdown total of the category to the cent» for the breakdown call.
- Update «month → quarter switch per HAN-24» (line ~358): Q4 row `carried_in: 300`, `limit: 1300`, plus `carried_from: { period_type: MONTHLY, period_start: '2026-09-01' }`. Comment: September 300 unspent now carries into Q4 (HAN-157).

- [ ] **Step 2: Run to verify they fail**

Run: `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts`
Expected: FAIL (compile errors / missing fields / `carried_in: 0`).

- [ ] **Step 3: Implement**

- `readLimits`: drop `period_type = ?` from both queries, select `cl.period_type` / `period_type`, version bound `effective_from <= ?`.
- `report()`: pass `versions: limits.versions` into `buildLimitReport`; `categoryInfo` unchanged.
- `readFacts`: compute per type in the chains `[earliest period_start of that type, latest limitPeriodEnd of that type)`; always include the report type covering at least `[start, end)`; one `fetchSpent` per type, concatenated. Keep a small private helper `spentRanges(type, start, end, chains): Map<LimitPeriodType, { start: string; end: string }>`.
- DTO fields as in Interfaces.

- [ ] **Step 4: Run to verify they pass**

Run: `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts` then `npx jest src/modules/category-limit`
Expected: PASS (whole files, old tests included).

- [ ] **Step 5: Commit**

```bash
git add src/modules/category-limit/limit-report.queries.ts src/modules/category-limit/limit-report.service.ts src/modules/category-limit/dto/limit-report.dto.ts src/modules/category-limit/limit-report.int-spec.ts
git commit -m "feat(limits): report carries across period types with carries_to and carried_from (HAN-157)"
```

---

### Task 3: `PUT carry-over` answers with the `carries_to` period

**Files:**
- Modify: `src/modules/category-limit/limit-report.service.ts` (`setCarryOver`), `src/modules/category-limit/category-limit.controller.ts` (Swagger description of the 200 response only, if it mentions "next period")
- Test: `src/modules/category-limit/limit-report.int-spec.ts` (`describe('carry-over')`)

**Interfaces:**
- Consumes: `LimitReportCategoryDto.carries_to` (Task 2).
- Produces: `setCarryOver` signature unchanged.

- [ ] **Step 1: Write the failing tests**

- `on the seam the response is the Q4 row`: month → quarter debt setup (Task 2), `carry(hid, cat, [MONTHLY, '2026-09-01'], false)` → response `{ limit_id: <quarterly version id>, limit_amount: 300, carried_in: 0, carried_from: null }`; then `carry(..., true)` → `{ limit_amount: 300, carried_in: -10 }`.
- `quarter closed mid-quarter: falls back to the marked row`: quarter → month mid-quarter setup, `carry(hid, cat, [QUARTERLY, '2026-10-01'], false)` → response `{ limit_amount: 300, carry_over: false, carries_to: null }`.
- Existing «falls back to the marked period row when the next period has no limit» and «marks and unmarks…» stay green unchanged.

- [ ] **Step 2: Run to verify they fail**

Run: `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts -t "carry-over"`
Expected: the two new tests FAIL (response is the marked row / a monthly report miss).

- [ ] **Step 3: Implement**

After the write: `marked = row of report(type, periodStart)`; if `marked.carries_to` → return the category row of `report(carries_to.period_type, carries_to.period_start)` (throw `InternalServerErrorException` as today if absent); else return `marked`.

- [ ] **Step 4: Run to verify they pass**

Run: `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/modules/category-limit/limit-report.service.ts src/modules/category-limit/category-limit.controller.ts src/modules/category-limit/limit-report.int-spec.ts
git commit -m "feat(limits): carry-over response follows the chain across types (HAN-157)"
```

---

### Task 4: A limit set after the old one expired starts from zero

**Files:**
- Modify: `src/modules/category-limit/limit-versions.ts`, `src/modules/category-limit/category-limit-write.ts` (`writeCategoryLimit`)
- Test: `src/modules/category-limit/limit-versions.spec.ts`, `src/modules/category-limit/limit-report.int-spec.ts` (`describe('carry-over')`, next to «DELETE then POST in the same period»)

**Interfaces:**
- Produces: `restartStop(versions: LimitVersion[], plan: LimitPlan, today: string): { period_type: LimitPeriodType; period_start: string } | null` in `limit-versions.ts` — the stop to insert, per spec «Следствия → Установка после того, как снятый лимит истёк».

- [ ] **Step 1: Write the failing unit tests** (`limit-versions.spec.ts`, use its existing builders; `plan = planLimitChange(versions, change, today)`)

- `expired monthly, yearly set later → stop on the month before the year`: monthly `['2025-06-01', '2026-04-01']`, set YEARLY on `2026-11-20` → `{ period_type: MONTHLY, period_start: '2025-12-01' }`.
- `expired monthly, quarterly set next month → stop on September`: monthly `['2026-01-01', '2026-12-01']`, set QUARTERLY on `2026-12-05` → `{ MONTHLY, '2026-09-01' }`.
- `removed limit still in force → null`: same monthly, set QUARTERLY on `2026-11-20` → `null`.
- `open limit, type change → null`: monthly `['2026-01-01', null]`, set QUARTERLY on `2026-11-15` → `null`.
- `nothing closed by the plan → null`: monthly `['2026-01-01', '2026-11-01']`, set MONTHLY on `2026-12-10` → `null`.
- `remove plan → null`: any versions, `change.kind === 'remove'` → `null`.

(The "period of `u` does not end on `S`" branch is defensive: an expired version closed by a plan always ends its period on `S` in practice. Keep the check, no test needed.)

- [ ] **Step 2: Run to verify they fail**

Run: `npx jest src/modules/category-limit/limit-versions.spec.ts`
Expected: FAIL (`restartStop` missing).

- [ ] **Step 3: Implement `restartStop` and wire it**

`restartStop`: null unless `change` inserted (`plan.insert`), no version in `versions` covers `today`, and some `versions` entry is in `plan.update`; take that version `u`, `S = plan.insert.effective_from`, `d = addDays(S, -1)`; null unless `limitPeriodEnd(u.period_type, d) === S`; else `{ period_type: u.period_type, period_start: limitPeriodStart(u.period_type, d) }`.
In `writeCategoryLimit`, after `applyPlan` and only for `change.kind === 'set'`: compute with `rows.map(toVersion)` (pre-plan) and `insertCarryStop(tx, { householdId, categoryId, periodType, periodStart }, opts.userId)` when non-null. Update the function's doc comment.

- [ ] **Step 4: Write the int tests**

After `remove` there is no open version, so set the new limit with the `limit()` helper (`limits.create`), not `upd` (`requireOpen` → 404).

- `expired monthly, yearly set in November: 2026 starts from zero`: `limit(cat, MONTHLY, 100, '2025-12-05')`, bill `2025-12-10` 40, `limits.remove(hid, userId, cat, at('2026-03-10'))`, `limit(cat, YEARLY, 1200, '2026-11-15')` → year 2026 row `{ carried_in: 0, carried_from: null }` (without the fix: 60); `stopsOf(cat)` contains `{ period_type: MONTHLY, period_start: '2025-12-01', created_by_id: userId }`.
- `removed on 15.11, quarterly set on 05.12: Q4 starts from zero`: `limit(cat, MONTHLY, 100, '2026-09-05')`, bill `2026-09-10` 30, `limits.remove(..., at('2026-11-15'))`, `limit(cat, QUARTERLY, 300, '2026-12-05')` → Q4 `carried_in: 0`.
- `removed on 15.11, quarterly set on 20.11: Q4 carries September`: same, but set on `'2026-11-20'` → Q4 `{ carried_in: 70, carried_from: { period_type: MONTHLY, period_start: '2026-09-01' } }`.

- [ ] **Step 5: Run to verify they pass**

Run: `npx jest src/modules/category-limit/limit-versions.spec.ts` and `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts src/modules/category-limit/category-limit.int-spec.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/modules/category-limit/limit-versions.ts src/modules/category-limit/limit-versions.spec.ts src/modules/category-limit/category-limit-write.ts src/modules/category-limit/limit-report.int-spec.ts
git commit -m "feat(limits): a limit set after the old one expired starts from zero (HAN-157)"
```

---

### Task 5: Full verification

- [ ] **Step 1:** Run `npm run verify` — Expected: type-check, lint, arch, dup, knip, unit tests all pass.
- [ ] **Step 2:** Run `npm run test:e2e` — Expected: all suites pass.
- [ ] **Step 3:** Start the app's Swagger (or inspect `SwaggerModule` output in the existing swagger test if any) and confirm `LimitReportCategoryDto` shows `carries_to` / `carried_from` as nullable `LimitPeriodRefDto`.
- [ ] **Step 4:** Commit any lint/format fixes: `git commit -am "chore(limits): HAN-157 lint fixes"` (skip if clean).
