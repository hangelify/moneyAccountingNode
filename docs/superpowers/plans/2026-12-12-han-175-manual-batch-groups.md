# HAN-175 Manual batch: groups and parts — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A manual-batch row may name a group (with or without a category) and may split its amount into `parts`, each becoming one line of the row's single bill.

**Architecture:** Approach A from the spec: the service turns every row into a list of parts (a row without `parts` is one part carrying the row's own target, amount and note). One path checks the parts' categories and sub-categories before the transaction, checks the sum, locks the groups `FOR SHARE` inside the write transaction, and writes one line per part. Shape errors stay in the DTO (validation pipe 400); link and sum errors use the batch's `{ index, field, message }` 400.

**Tech Stack:** NestJS, MikroORM (PostgreSQL), class-validator / class-transformer, Jest (unit `*.spec.ts`, int/e2e via `test/jest-e2e.json`).

**Spec:** `docs/superpowers/specs/2026-12-12-han-175-manual-batch-groups-design.md`

## Global Constraints

- Target of a row or a part: `sub_category_id?`, `category_id?`, `group_id?` (uuid, never null here); at least one, any combination.
- `group_id` is always stored as the line's manual group (`bill_sub_categories.group_id`), even when equal to the category's group.
- `parts`: 2..20 items; a row with `parts` must not send `sub_category_id` / `category_id` / `group_id`.
- Sum of parts equals the row's `amount` to the cent (compare in integer cents), else 400 `{ index, field: 'parts' }`.
- Line name: `part.note ?? row.note ?? subCat.name ?? category.name ?? group.name`.
- Part error fields are prefixed `parts.<j>.` (e.g. `parts.1.group_id`); rows without parts keep today's field names.
- Response shape and `client_batch_id` replay unchanged.
- `npm run verify` green (it runs type-check, lint, arch, dup, knip, unit tests); int/e2e via `npm run test:e2e`.

## Review Focus

1. A part with a sub-category of a different category than the part's `category_id` → 400 `parts.j.sub_category_id` (same rule as rows) — test in Task 2.
2. Amounts like `0.1 + 0.2` vs row `0.3` must pass (float sum) — cent comparison; test in Task 2.
3. A group of household B named only inside a part → 400 with `field: 'parts.j.group_id'` and nothing saved — test in Task 2.
4. Replay of a split batch returns the same single bill (no extra bills, `amount_mismatch: false`) — test in Task 2.
5. A row with only `sub_category_id` (no `category_id`) still gets the sub-category's category on the line — test in Task 2.

---

### Task 1: DTO — row target, `group_id`, `parts`

**Files:**
- Modify: `src/modules/bill/dto/manual-batch.dto.ts`
- Test: `src/modules/bill/dto/manual-batch.dto.spec.ts`

**Interfaces:**
- Produces:
  - `export const MIN_MANUAL_PARTS = 2; export const MAX_MANUAL_PARTS = 20;`
  - `export class ManualBatchPartDto { sub_category_id?: string; category_id?: string; group_id?: string; amount: number; note?: string }` — `amount` with the same decorators as the row's; `note` same as the row's (trim, 1..255).
  - `ManualBatchRowDto`: `category_id?: string` (now optional), new `group_id?: string`, new `parts?: ManualBatchPartDto[]`.
- Constraint names the tests rely on: `isDefined` on `sub_category_id` when no target (pattern of `CreateBillItemDto`, message `'Send sub_category_id, category_id, group_id or a combination'`), only for a row without `parts`; `notWithParts` on each of the three row target fields when `parts` is sent; `arrayMinSize` / `arrayMaxSize` on `parts`.

- [ ] **Step 1: Write the failing tests** in `manual-batch.dto.spec.ts` (the `row()` helper still sends `category_id`; pass `category_id: undefined` to drop it):

```ts
it('accepts a group alone, a group with a category, and parts', () => {
  expect(rowFailures({ category_id: undefined, group_id: randomUUID() })).toEqual([]);
  expect(rowFailures({ group_id: randomUUID() })).toEqual([]);
  expect(rowFailures({ category_id: undefined, sub_category_id: randomUUID() })).toEqual([]);
  expect(rowFailures({
    category_id: undefined, amount: 100,
    parts: [
      { group_id: randomUUID(), amount: 27 },
      { category_id: randomUUID(), group_id: randomUUID(), amount: 30, note: 'milk' },
      { sub_category_id: randomUUID(), amount: 43 },
    ],
  })).toEqual([]);
});

it('needs a target on a row without parts and on each part', () => {
  expect(rowFailures({ category_id: undefined })).toEqual(['rows.0.sub_category_id.isDefined']);
  expect(rowFailures({
    category_id: undefined,
    parts: [{ amount: 1 }, { group_id: randomUUID(), amount: 0.5 }],
  })).toEqual(['rows.0.parts.0.sub_category_id.isDefined']);
});

it('refuses a row target together with parts', () => {
  const parts = [{ group_id: randomUUID(), amount: 1 }, { group_id: randomUUID(), amount: 0.5 }];
  expect(rowFailures({ parts })).toEqual(['rows.0.category_id.notWithParts']);
  expect(rowFailures({ category_id: undefined, group_id: randomUUID(), parts }))
    .toEqual(['rows.0.group_id.notWithParts']);
  expect(rowFailures({ category_id: undefined, sub_category_id: randomUUID(), parts }))
    .toEqual(['rows.0.sub_category_id.notWithParts']);
});

it('takes 2 to 20 parts with valid amounts', () => {
  const part = () => ({ group_id: randomUUID(), amount: 1 });
  expect(rowFailures({ category_id: undefined, parts: [part()] }))
    .toEqual(['rows.0.parts.arrayMinSize']);
  expect(rowFailures({ category_id: undefined, parts: Array.from({ length: 21 }, part) }))
    .toEqual(['rows.0.parts.arrayMaxSize']);
  expect(rowFailures({ category_id: undefined, parts: [part(), { group_id: randomUUID(), amount: 0 }] }))
    .toEqual(['rows.0.parts.1.amount.isPositive']);
  expect(rowFailures({ category_id: undefined, parts: [part(), { group_id: 'x', amount: 1 }] }))
    .toEqual(['rows.0.parts.1.group_id.isUuid']);
});
```

- [ ] **Step 2: Run and see them fail**

Run: `npm test -- src/modules/bill/dto/manual-batch.dto.spec.ts`
Expected: FAIL (unknown `parts`/`group_id`, `category_id.isUuid` on missing category).

- [ ] **Step 3: Implement** in `manual-batch.dto.ts`: `ManualBatchPartDto`, row fields as in Interfaces. `parts`: `@IsArray() @ArrayMinSize(MIN_MANUAL_PARTS) @ArrayMaxSize(MAX_MANUAL_PARTS) @ValidateNested({ each: true }) @Type(() => ManualBatchPartDto) @IsOptional()`. The target rule on the part and on the row (row only when `parts == null`) mirrors `CreateBillItemDto.sub_category_id` (`@ValidateIf` + `@IsDefined`). `notWithParts` is one `ValidateBy` factory reused on the three row target fields (pattern of `notWithMarketName`), message `'Send parts or a row target, not both'`. Swagger: describe `group_id` ("Manual group of the line; with or without a category") and `parts` ("Splits the row's amount: one bill, one line per part; the parts sum to amount"). If `npm run dup` flags the target-field block shared with the row, move the three decorated fields into one base class `ManualBatchTargetDto` that both extend.

- [ ] **Step 4: Run and see them pass**

Run: `npm test -- src/modules/bill/dto/manual-batch.dto.spec.ts`
Expected: PASS, old cases included.

- [ ] **Step 5: Commit**

```bash
git add src/modules/bill/dto/manual-batch.dto.ts src/modules/bill/dto/manual-batch.dto.spec.ts
git commit -m "feat(bill): manual batch rows take a group and parts (HAN-175)"
```

### Task 2: Service — rows as parts, groups locked, one line per part

**Files:**
- Modify: `src/modules/bill/line-groups.ts`
- Modify: `src/modules/bill/manual-bill-batch.service.ts`
- Test: `src/modules/bill/manual-bill-batch.int-spec.ts`

**Interfaces:**
- Consumes: `ManualBatchPartDto`, `ManualBatchRowDto.parts/group_id` (Task 1); `lockLineGroups`, `applyLineGroup`, `assignLineCategory`.
- Produces:
  - `line-groups.ts`: `export async function findLockedGroups(em: EntityManager, householdId: string, ids: Iterable<string>): Promise<Map<string, CategoryGroup>>` — the live groups of the household among `ids`, `FOR SHARE`, no throw; `lockLineGroups` becomes a wrapper that calls it and throws its current 400 on missing ids (behaviour and message unchanged).
  - In the service (private): `interface BatchPart { index: number; field: string; sub_category_id?: string; category_id?: string; group_id?: string; amount: number; note?: string }` where `field` is `''` for a row without parts and `` `parts.${j}.` `` for a part; `function rowParts(row: ManualBatchRowDto, index: number): BatchPart[]`.

- [ ] **Step 1: Write the failing int tests** in `manual-bill-batch.int-spec.ts`. Fixtures: add groups to household A (`a.pets`, `a.home`, and `a.groceries` set as `categories.group_id` of `a.food`), a group of B (`b.pets`), and a deleted group of A (`a.gone`, `deleted_at = now()`), inserted with `insert into category_groups (id, name, household_id, deleted_at) values (?, ?, ?, ?)`; clean them up in `afterAll` after categories. Read lines with a query that also selects `l.group_id`. Tests:

```ts
it('saves a row with a group and no category as a group-only line', async () => {
  const { body } = await save(batch([row({ category_id: undefined, group_id: a.pets })]));
  // one line: category_id null, sub_category_id null, group_id a.pets, raw_name 'Pets', amount 2.5
});

it('keeps a group equal to the category group as manual', async () => {
  await save(batch([row({ group_id: a.groceries })]));
  // line: category_id a.food, group_id a.groceries (not null)
});

it('takes the category from a sub-category alone', async () => {
  await save(batch([row({ category_id: undefined, sub_category_id: a.bread })]));
  // line: category_id a.food, sub_category_id a.bread, raw_name 'Bread'
});

it('splits a row into one bill with a line per part', async () => {
  const { body } = await save(batch([row({
    category_id: undefined, amount: 100, note: 'Kaufland run',
    parts: [
      { group_id: a.home, amount: 27 },
      { category_id: a.food, amount: 30, note: 'milk' },
      { sub_category_id: a.bread, group_id: a.pets, amount: 43 },
    ],
  })]));
  expect(body.bills).toHaveLength(1);
  expect(body.bills[0]).toMatchObject({ total_amount: 100, amount_mismatch: false });
  // lines (sorted by amount): 27 → group a.home, raw_name 'Kaufland run';
  // 30 → category a.food, no group, raw_name 'milk';
  // 43 → category a.food, sub a.bread, group a.pets, raw_name 'Kaufland run'
});

it('accepts parts that sum to the amount despite float error', async () => {
  await save(batch([row({ category_id: undefined, amount: 0.3,
    parts: [{ group_id: a.home, amount: 0.1 }, { group_id: a.pets, amount: 0.2 }] })]));
  // one bill, two lines
});

it('rejects parts that miss the amount by a cent and saves nothing', async () => {
  const dto = batch([row(), row({ category_id: undefined, amount: 10,
    parts: [{ group_id: a.home, amount: 5 }, { group_id: a.pets, amount: 4.99 }] })]);
  const res = await rejection(dto);
  expect(res.errors).toEqual([{ index: 1, field: 'parts', message: expect.any(String) }]);
  expect(await billsOfKey(dto.client_batch_id)).toEqual([]);
});

it('rejects a foreign or deleted group, in a row and in a part', async () => {
  const dto = batch([
    row({ category_id: undefined, group_id: b.pets }),
    row({ category_id: undefined, amount: 2,
      parts: [{ group_id: a.home, amount: 1 }, { group_id: a.gone, amount: 1 }] }),
  ]);
  const res = await rejection(dto);
  expect(res.errors).toEqual([
    { index: 0, field: 'group_id', message: 'Category group not found' },
    { index: 1, field: 'parts.1.group_id', message: 'Category group not found' },
  ]);
  expect(await billsOfKey(dto.client_batch_id)).toEqual([]);
});

it('reports bad categories of parts by part', async () => {
  const res = await rejection(batch([row({ category_id: undefined, amount: 2,
    parts: [{ category_id: b.food, amount: 1 }, { category_id: a.fun, sub_category_id: a.bread, amount: 1 }] })]));
  expect(res.errors).toEqual([
    { index: 0, field: 'parts.0.category_id', message: 'Category not found' },
    { index: 0, field: 'parts.1.sub_category_id', message: 'Sub-category is not in this category' },
  ]);
});

it('answers a resent split submit with the same single bill', async () => {
  // save a 2-part row, resend the same dto: created false, same bill id, 1 bill, 2 lines in DB
});
```

Write the commented assertions as real `expect`s against the lines query.

- [ ] **Step 2: Run and see them fail**

Run: `npm run test:e2e -- src/modules/bill/manual-bill-batch.int-spec.ts`
Expected: new tests FAIL; old tests still PASS.

- [ ] **Step 3: Extract `findLockedGroups`** in `line-groups.ts`; `lockLineGroups` delegates to it.

- [ ] **Step 4: Rework the service** (`manual-bill-batch.service.ts`):
  - `rowParts(row, index)`: `row.parts` mapped with `field: 'parts.<j>.'`, else one part from the row's own target/amount/note with `field: ''`.
  - `checkRows`: collect category/sub-category/market ids from all parts (markets still per row); per-part checks emit `field: part.field + 'category_id' | 'sub_category_id'`. Category check only when `category_id` is sent; the sub-category-of-category check only when both are sent. Sum check per row with parts: `Math.round(row.amount * 100) !== sum(Math.round(p.amount * 100))` → `{ index, field: 'parts', message: 'Parts must sum to the amount' }`.
  - `write`: before building bills, `findLockedGroups(em, householdId, <all part group ids>)`; every missing id → `{ index, field: part.field + 'group_id', message: 'Category group not found' }`, thrown as the batch's 400 (same body shape as `checkRows`; extract a `rejectRows(errors)` helper used by both). Then one `BillSubCategory` per part: `assignLineCategory(line, subCat, category)`, `line.group = group` when `group_id`, `raw_name` by the Global Constraints chain, `product_count = 1`, `amount = part.amount`. Bill `amount` stays `row.amount`.
  - The thrown 400 inside `em.transactional` rolls the batch back; make sure the existing unique-key catch still only handles `UniqueConstraintViolationException`.

- [ ] **Step 5: Run and see them pass**

Run: `npm run test:e2e -- src/modules/bill/manual-bill-batch.int-spec.ts src/modules/bill/line-groups.int-spec.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/modules/bill/line-groups.ts src/modules/bill/manual-bill-batch.service.ts src/modules/bill/manual-bill-batch.int-spec.ts
git commit -m "feat(bill): manual batch saves groups and split rows (HAN-175)"
```

### Task 3: e2e, Swagger and verify

**Files:**
- Test: `test/manual-batch.e2e-spec.ts`

**Interfaces:**
- Consumes: the endpoint as changed by Tasks 1–2.

- [ ] **Step 1: Write the failing e2e tests** in `test/manual-batch.e2e-spec.ts` (follow its existing setup; create one group in the test household via SQL or `POST /households/:hid/category-groups`, whichever the file's fixtures already make easy):

```ts
it('saves a split row as one bill through the app', async () => {
  // POST rows: [{ bill_date, amount: 10, parts: [{ group_id, amount: 4 }, { category_id, amount: 6 }] }]
  // expect 201, body.bills length 1, total_amount 10;
  // GET /households/:hid/bills/:id → 2 items; the group part answers group { id, name, manual: true }
});

it('answers a row target with parts through the validation pipe', async () => {
  // expect 400, message contains 'rows.0.category_id' / 'Send parts or a row target, not both'
});
```

Extend `documents both 400 shapes` only if it asserts the request schema: then expect `ManualBatchPartDto` in the Swagger components and `parts` / `group_id` on `ManualBatchRowDto`.

- [ ] **Step 2: Run them**

Run: `npm run test:e2e -- test/manual-batch.e2e-spec.ts`
Expected: PASS (behaviour came in Tasks 1–2; a failure here is a wiring or Swagger gap to fix in this task).

- [ ] **Step 3: Full check**

Run: `npm run verify && npm run test:e2e`
Expected: all green (no knip unused exports, no dup report).

- [ ] **Step 4: Commit**

```bash
git add test/manual-batch.e2e-spec.ts
git commit -m "test(bill): split manual rows through the app (HAN-175)"
```
