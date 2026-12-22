# HAN-198 Список чеков группы — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `GET …/bills/by-category-group/:groupId` с итогом, равным строке группы отчёта (с фильтром категории — строке раскрытия); `by-category` на правиле HAN-196 при заданном периоде; подгрузка курсов во всех трёх списках (закрывает HAN-161).

**Architecture:** три списка (категория, группа, вне лимитов) — один набор запросов над «срезом» — SQL-предикатом позиции `bill_sub_categories`. Срезы на правиле строятся из `lineTargetSql` (`limited-categories.ts`, не меняется). Итог округляется по `(category_id, sub_category_id)`, как `fetchSpent`. Перед чтением сервис подгружает курсы `loadRateDays` по диапазону фильтра.

**Tech Stack:** NestJS, MikroORM (PostgreSQL, сырой SQL), class-validator, Jest: `npm test` — unit `*.spec.ts`; `npm run test:e2e -- <путь>` — `*.int-spec.ts` и `*.e2e-spec.ts` на настоящей БД.

**Spec:** `docs/superpowers/specs/2026-12-12-han-198-group-bills-list-design.md`

## Global Constraints

- Правило «куда считается позиция» — только `lineTargetSql` в `src/modules/bill/limited-categories.ts`; его не менять и не дублировать.
- Итог среза: `ROUND(SUM(l.amount * fx.factor), 2)` по `(l.category_id, l.sub_category_id)`, затем сумма; строки без курса — вне итога, считаются в `unconverted_lines`.
- Период правила — `[limitPeriodStart(type, day), limitPeriodEnd(type, day))`; `day` по умолчанию — сегодня (UTC); `date_from`/`date_to` только сужают период.
- `by-category` без `period_type` — ответ и поведение как сейчас (существующие тесты без правок).
- `date` без `period_type` у `by-category` → 400 (уточнение спеки: `period_type` без `date` — сегодня, как у `outside-limits`).
- Группа удалена или чужая → 404; категория фильтра чужая → 404, архивная — допустима; `category_id=none` — позиции без категории.
- `readHouseholdCurrency` удаляется; валюта — из `loadRateDays` (или из ссылки на категорию, когда дат нет вовсе).
- Миграций нет, `migration:drift` чистый. Swagger: группы и ручные группы позиций читаются по текущему состоянию, и для прошлых периодов тоже.

## Review Focus

1. У группы только квартальный лимит, список запрошен помесячно: список пуст, `group_total: 0` — как отчёт, где строки группы нет. Тест в Task 4.
2. Позиция с ручной группой с лимитом, чья категория имеет свой лимит: в списке группы есть, в `by-category` с периодом — нет, без периода — есть. Тесты в Task 3 и Task 4.
3. Чек с позициями группы и вне её: показывается целиком (`total_amount`), `group_amount` — только доля группы. Тест в Task 4.
4. `date_from`/`date_to` вне периода: пустой список с периодом и валютой, подгрузка курсов не падает. Тест в Task 2.
5. Фильтр архивной категории в списке группы: список и `category.archived: true`. Тест в Task 4.

---

### Task 1: Срез позиции — общие запросы трёх списков

Чистый рефакторинг: `by-category` и `outside-limits` переходят на общий модуль, их ответы не меняются.

**Files:**
- Create: `src/modules/bill/bill-slice.queries.ts`
- Create: `src/modules/bill/bill-slice-refs.ts` — `readCategoryRef` (перенос из `bill-by-category.queries.ts`)
- Delete: `src/modules/bill/bill-by-category.queries.ts`, `src/modules/bill/bill-outside-limits.queries.ts` (кроме `readHouseholdCurrency` — уходит в Task 2; до тех пор перенести его в `bill-slice-refs.ts`)
- Modify: `src/modules/bill/bill-crud.service.ts` — `listBillsByCategory`, `listBillsOutsideLimits`
- Test: существующие `src/modules/bill/bill-by-category.int-spec.ts`, `src/modules/bill/bill-outside-limits.int-spec.ts`, `test/bills-by-category.e2e-spec.ts`, `test/bills-outside-limits.e2e-spec.ts` — без правок

**Interfaces:**
- Produces (`bill-slice.queries.ts`):
  - `interface LinePeriod { householdId: string; start: string; end: string }`
  - `type LineSlice = (line: string) => SqlFragment` — предикат позиции по алиасу (код, не ввод)
  - `categoryLines(categoryId: string): LineSlice` — `${line}.category_id = ?`
  - `targetLines(p: LinePeriod, target: \`category:${string}\` | \`group:${string}\`): LineSlice` — `lineTargetSql(line, …, [p.start, p.end)) = ?`
  - `outsideLines(p: LinePeriod): LineSlice` — через `outsideLimitsLine`
  - `andCategory(slice: LineSlice, categoryId: string | null): LineSlice` — добавляет `${line}.category_id = ?` или `IS NULL`
  - `inSlice(w: ListWhere, slice: LineSlice): ListWhere` — `EXISTS` позиции среза у чека
  - `inPeriod(w: ListWhere, p: { start: string; end: string }): ListWhere` — `b.bill_date >= ? AND b.bill_date < ?`
  - `countBills(conn, w): Promise<number>` (перенос)
  - `readSliceTotal(conn, scope: { source: string }, slice: LineSlice, w): Promise<{ total: number; unconverted_lines: number }>`
  - `type SlicePageRow = ListRow & { slice_amount: string | null }`
  - `readSlicePage(conn, scope: { source: string; itemTolerance: number; limit: number; offset: number }, slice: LineSlice, w): Promise<SlicePageRow[]>`
- Produces (`bill-slice-refs.ts`): `readCategoryRef(conn, householdId, categoryId): Promise<CategoryRefRow | undefined>` (как сейчас)

- [ ] **Step 1: Прогнать существующие тесты списков как базу**

Run: `npm run test:e2e -- src/modules/bill/bill-by-category.int-spec.ts src/modules/bill/bill-outside-limits.int-spec.ts test/bills-by-category.e2e-spec.ts test/bills-outside-limits.e2e-spec.ts`
Expected: PASS

- [ ] **Step 2: Создать `bill-slice.queries.ts` и `bill-slice-refs.ts` по Interfaces**

`readSliceTotal`/`readSlicePage` — SQL из нынешних `readOtherTotal`/`readOtherPage` с предикатом `slice('l')` / `slice('bill_sub_categories')` вместо `outside(...)`; группировка итога `l.category_id, l.sub_category_id` (для одной категории совпадает с нынешней по `sub_category_id`). Порядок параметров — как в SQL: tolerance, source ×2, параметры предиката, `w.params`, limit, offset.

- [ ] **Step 3: Перевести `listBillsByCategory` и `listBillsOutsideLimits` на срез**

Категория: `inSlice(base, categoryLines(id))`; вне лимитов: `inSlice(inPeriod(base, p), outsideLines(p))`. Поля ответа `category_amount`/`other_amount` — из `slice_amount`. Удалить старые файлы запросов.

- [ ] **Step 4: Прогнать тесты Step 1 и `npm run verify`**

Expected: PASS, без правок тестов.

- [ ] **Step 5: Commit**

```bash
git add -A src/modules/bill
git commit -m "refactor(bill): one set of queries over a line slice for the sliced lists (HAN-198)"
```

---

### Task 2: Подгрузка курсов в списках (HAN-161)

**Files:**
- Modify: `src/modules/bill/bill-crud.service.ts`
- Modify: `src/modules/bill/bill-slice-refs.ts` — удалить `readHouseholdCurrency`
- Test: `src/modules/bill/bill-outside-limits.int-spec.ts`, `src/modules/bill/bill-by-category.int-spec.ts`

**Interfaces:**
- Consumes: `loadRateDays(conn, rates, householdId, start, end, currency?)` из `household-conversion.ts`
- Produces (приватно в `BillCrudService`): `listRateRange(filters: ListBillsQueryDto, period?: { start: string; end: string }): { start: string; end: string } | null` — `start = max(period.start, date_from)`, `end = min(period.end, date_to + 1 день)`; `null`, если нет ни начала, ни конца. Курсы грузятся **до** параллельных чтений.

- [ ] **Step 1: Написать падающие тесты «холодного» курса**

В обоих int-spec добавить в `RATES` день `'2026-10-20': { USD: 18.0 }`, **не** включая его в `ensureDays` из `beforeAll` (отдельный объект `COLD_RATES`, который `provider.answer` тоже отдаёт). Чек USD 18 за `2026-10-20` в `home` (вне лимитов) / в `food`.
```ts
it('loads a missing rate before reading (HAN-161)', async () => {
  const r = await list({ date_from: '2026-10-20', date_to: '2026-10-20' });
  expect(r.data.find((x) => x.id === b.cold)?.other_amount).toBe(16.2); // 18 USD * 18 / 20
  expect(r.unconverted_lines).toBe(0);
});
```
Для `by-category` — то же с `category_amount` и `date_from`/`date_to`. Уже существующие тесты с ожидаемыми списками/итогами поправить на новый чек, если он попадает в их диапазон (или поставить чек вне их диапазона — предпочтительно).

- [ ] **Step 2: Run, verify FAIL** (`other_amount: null`, `unconverted_lines: 1`)

Run: `npm run test:e2e -- src/modules/bill/bill-outside-limits.int-spec.ts src/modules/bill/bill-by-category.int-spec.ts`

- [ ] **Step 3: Реализовать `listRateRange` и вызов `loadRateDays` (с `filters.currency`) в обоих списках**

`outside-limits`: валюта ответа — результат `loadRateDays`; `readHouseholdCurrency` удалить. `by-category`: при `null`-диапазоне — валюта из `readCategoryRef`.

- [ ] **Step 4: Добавить тест Review Focus 4 и прогнать**

```ts
it('dates outside the period: empty list, period and currency, no rate error', async () => {
  const r = await list({ date_from: '2026-12-01', date_to: '2026-12-31' });
  expect(r).toMatchObject({ data: [], other_total: 0, household_currency: 'EUR', start: '2026-10-01' });
});
```
(в `outside-limits` уже есть похожий тест — дополнить его, а не дублировать.)
Expected: PASS всех тестов файлов.

- [ ] **Step 5: Commit**

```bash
git commit -am "fix(bill): sliced lists load missing rates before reading (HAN-161, HAN-198)"
```

---

### Task 3: `by-category` на правиле при заданном периоде

**Files:**
- Create: `src/modules/bill/dto/bills-by-category-query.dto.ts`
- Modify: `src/modules/bill/dto/bills-by-category-response.dto.ts`, `src/modules/bill/dto/api-responses.decorator.ts`, `src/modules/bill/bill.controller.ts`, `src/modules/bill/bill-crud.service.ts`
- Test: `src/modules/bill/bill-by-category.int-spec.ts`

**Interfaces:**
- Produces: `class BillsByCategoryQueryDto extends ListBillsQueryDto { period_type?: LimitPeriodType; date?: string }` (`@IsOptional() @IsEnum`, `@IsOptional() @IsCalendarDate()`); `listBillsByCategory(householdId, categoryId, filters: BillsByCategoryQueryDto, now: Date = new Date())`
- Produces: в `BillsByCategoryResponseDto` необязательные `period_type?`, `start?`, `end?` (только при заданном периоде)
- Consumes: `targetLines`, `inPeriod` (Task 1); `listRateRange` (Task 2)

- [ ] **Step 1: Написать падающие тесты** — в `bill-by-category.int-spec.ts` блок `describe('with a limit period (HAN-198)')` на отдельном бюджете с группой: `food` с лимитом MONTHLY, группа `pets` с лимитом MONTHLY; чеки: `food` 30; `food` 12 с ручной группой `pets`; `food` 5 в `2026-11-02`.
```ts
it('with a period lists only lines counting against the category', async () => {
  const r = await listP({ period_type: MONTHLY, date: '2026-10-15' });
  expect(r.category_total).toBe(30);
  expect(r).toMatchObject({ period_type: MONTHLY, start: '2026-10-01', end: '2026-11-01' });
});
it('equals the report row of the category', async () => {
  const report = await reports.report(gh, MONTHLY, '2026-10-15');
  expect((await listP({ period_type: MONTHLY, date: '2026-10-15' })).category_total)
    .toBe(report.categories.find((c) => c.category_id === food)!.spent);
});
it('without a period still lists every line of the category', async () => {
  expect((await listP({})).category_total).toBe(47);
});
it('rejects date without period_type', async () => {
  await expect(listP({ date: '2026-10-15' })).rejects.toBeInstanceOf(BadRequestException);
});
```
`reports` — `LimitReportService` (добавить в testing-модуль провайдеры `LimitReportService`; импорт из `../category-limit`).

- [ ] **Step 2: Run, verify FAIL**

Run: `npm run test:e2e -- src/modules/bill/bill-by-category.int-spec.ts`

- [ ] **Step 3: Реализовать DTO, ветку периода в сервисе (`inSlice(inPeriod(base, p), targetLines(p, \`category:${id}\`))`), 400 для `date` без `period_type`, Swagger (описание полей и эндпоинта, 400)**

- [ ] **Step 4: Run, verify PASS** (весь файл + `test/bills-by-category.e2e-spec.ts`)

- [ ] **Step 5: Commit**

```bash
git commit -am "feat(bill): bills of a category follow the line rule for a limit period (HAN-198)"
```

---

### Task 4: Список чеков группы

**Files:**
- Create: `src/modules/bill/dto/bills-by-group-query.dto.ts`, `src/modules/bill/dto/bills-by-group-response.dto.ts`
- Create: `src/modules/bill/bill-by-group.int-spec.ts`
- Modify: `src/modules/bill/bill-slice-refs.ts` — `readGroupRef`
- Modify: `src/modules/bill/bill-crud.service.ts`, `src/modules/bill/bill.controller.ts`, `src/modules/bill/dto/api-responses.decorator.ts`

**Interfaces:**
- Produces: `class BillsByGroupQueryDto extends OutsideLimitsQueryDto { category_id?: string }` — `@IsOptional() @ValidateIf((_, v) => v !== 'none') @IsUUID()`
- Produces: `readGroupRef(conn, householdId, groupId): Promise<{ id: string; name: string } | undefined>` — не удалённая группа бюджета
- Produces: `listBillsByGroup(householdId: string, groupId: string, query: BillsByGroupQueryDto, now: Date = new Date()): Promise<BillsByGroupResponseDto>`
- Produces: `BillsByGroupResponseDto { data: (BillListItemDto & { group_amount: number | null })[]; meta; group: { id; name }; category: BillsCategoryRefDto | null; period_type; start; end; group_total: number; household_currency: Currency; unconverted_lines: number }`
- Route: `@Get('by-category-group/:groupId')` (до `@Get(':id')`), `ParseUUIDPipe`, `@ApiBillsByGroupResponses()`
- Consumes: `targetLines`, `andCategory`, `inSlice`, `inPeriod`, `readSliceTotal`, `readSlicePage`, `countBills` (Task 1); `listRateRange` (Task 2); `readCategoryRef`

- [ ] **Step 1: Написать падающие int-тесты** (`bill-by-group.int-spec.ts`; модуль как в `bill-outside-limits.int-spec.ts` + `LimitReportService`). Фикстуры (EUR, октябрь 2026): группа `groceries` с лимитом MONTHLY, `bread`, `dairy` в ней (подкатегории с копейками, напр. 3 позиции по 0.335 в двух подкатегориях); `toys` (своя категория с лимитом) с позицией 7 в ручной группе `groceries`; позиция «только группа» 4 (`category_id` NULL, группа `groceries`); чек `bread` 10 + `toys` 3 без ручной группы; группа `seasonal` только с QUARTERLY-лимитом и категорией `fir` (позиция 9); удалённая группа; архивная категория `oldbread` в `groceries` с позицией 2.
```ts
it('the total equals the report row of the group', …)            // group_total === groups[].spent
it('with a category it equals the breakdown row, foreign and none included', …)
  // для каждого элемента report.groups[g].categories: list({category_id: c.category_id ?? 'none'}).group_total === c.spent
  // и сумма их === group_total без фильтра
it('a bill shows whole with the group share', …)                // total_amount 13, group_amount 10
it('a manual group line is in the group list, not in its own category with a period', …)
it('a group with only a quarterly limit lists nothing monthly', …) // seasonal: data [], group_total 0
it('an archived category filter lists its bills', …)            // category.archived true
it('answers the group, the category and the period', …)
it('404 for a deleted group, another household's group, another household's category', …)
it('loads a missing rate before reading', …)                     // как в Task 2
```

- [ ] **Step 2: Run, verify FAIL**

Run: `npm run test:e2e -- src/modules/bill/bill-by-group.int-spec.ts`

- [ ] **Step 3: Реализовать DTO, `readGroupRef`, `listBillsByGroup`, маршрут, Swagger**

Порядок в сервисе: `readGroupRef` (404) → при UUID `readCategoryRef` (404) → `loadRateDays` → параллельно count/total/page. Описание эндпоинта: итог = `spent` строки группы, с `category_id` — строке раскрытия; `none` — позиции без категории; группы и ручные группы — по текущему состоянию.

- [ ] **Step 4: Run, verify PASS; `npm run verify`**

- [ ] **Step 5: Commit**

```bash
git add src/modules/bill
git commit -m "feat(bill): bills of a group limit, with a category filter (HAN-198)"
```

---

### Task 5: E2E через приложение

**Files:**
- Create: `test/bills-by-group.e2e-spec.ts`
- Modify: `test/bills-by-category.e2e-spec.ts`

- [ ] **Step 1: Написать e2e** (по образцу `test/bills-outside-limits.e2e-spec.ts`, группы и лимит группы через API):
  - список группы: итог = `groups[].spent` отчёта; с `category_id` = строка раскрытия; `category_id=none`;
  - 400: нет `period_type`; `groupId` не UUID; `category_id=abc`;
  - 404: чужая группа, удалённая группа (`DELETE /category-groups/:id`), чужая категория;
  - 403 чужой бюджет, 401 без токена; `GET /bills/:id` работает; эндпоинт есть в Swagger;
  - `by-category`: с `period_type=MONTHLY` итог = `categories[].spent` при позиции с ручной группой с лимитом; `date` без `period_type` → 400.

- [ ] **Step 2: Run, verify PASS**

Run: `npm run test:e2e -- test/bills-by-group.e2e-spec.ts test/bills-by-category.e2e-spec.ts`

- [ ] **Step 3: Полная проверка**

Run: `npm run verify && npm run test:e2e && npm run migration:drift`
Expected: всё зелёное, drift чистый.

- [ ] **Step 4: Commit**

```bash
git add test
git commit -m "test(bill): bills of a group and of a category with a period through the app (HAN-198)"
```
