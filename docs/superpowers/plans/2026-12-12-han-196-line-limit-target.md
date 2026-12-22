# HAN-196 Единое правило «куда считается позиция» — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** одно правило в `limited-categories.ts` решает, в какой лимит идёт позиция чека за период; на нём работают `other_spent` и факт строк категорий отчёта и `GET /bills/outside-limits`.

**Architecture:** правило — скалярное SQL-выражение над позицией: ключ цели `'category:<uuid>'`, `'group:<uuid>'` или `NULL` («Прочие»). Outside-limits проверяет «ключ `IS NULL`». Отчёт считает ключ для периода самой позиции (bucket своего типа), группирует по нему и разбирает ключ в `LimitTarget` в TS. Факт строки категории берёт только строки с целью-категорией.

**Tech Stack:** NestJS, MikroORM (PostgreSQL, сырой SQL), Jest: `npm test` — unit `*.spec.ts`, `npm run test:e2e -- <путь>` — `*.int-spec.ts` и `*.e2e-spec.ts` на настоящей БД.

**Spec:** `docs/superpowers/specs/2026-12-12-han-196-line-limit-target-design.md`

## Global Constraints

- Правило по шагам: ручная группа (`bill_sub_categories.group_id`) с лимитом → группа; иначе категория с лимитом → категория; иначе группа позиции `coalesce(позиция.group_id, категория.group_id)` с лимитом → группа; иначе `NULL`.
- «Лимит в периоде `[from, to)`» = версия `category_limits` этого бюджета любого `period_type` с `effective_from < to AND (effective_to IS NULL OR effective_to > from)` — как сейчас.
- Правило записано только в `src/modules/bill/limited-categories.ts`. Имена алиасов и колонок в SQL — из кода, никогда из ввода.
- Отчёт: период позиции для правила = `[bucket, bucket + длина периода типа строки)`. Outside-limits: `[start, end)` запроса.
- Строки с целью-группой в отчёте этой задачи ни в какую строку и ни в `other_spent` не идут (их покажет HAN-197).
- Ответы API не меняются по форме. Миграций нет. `by-category` не трогаем (HAN-198).
- Существующие тесты отчёта и outside-limits без групп проходят без правок ожиданий (кроме двух, перечисленных в задачах, где проверялось само отсутствие групп в правиле).

## Review Focus

1. Лимит категории заменён лимитом группы посреди месяца (HAN-169): в этом месяце обе версии «в периоде», позиции идут в категорию (шаг 2), не теряются и не задваиваются — тест в Task 1 (`both a category and its group limited in the period → category`).
2. Прошлый период цепочки, когда лимита ручной группы ещё не было: позиция считается в факт категории того периода, и перенос остатка это учитывает — тест в Task 2.
3. Квартальный отчёт при месячном лимите ручной группы только в одном месяце квартала: лимит «в периоде» квартала, позиции всего квартала уходят в группу — тест в Task 2.
4. Категорию переложили в группу с лимитом после даты чека: прошлые позиции считаются по текущему составу (группа) — тест в Task 1 (`category moved into a limited group later → group`).
5. Строка `category_limits` другого бюджета, указывающая на категорию этого (FK не мешает), не должна делать позицию ограниченной: правило фильтрует `household_id` — тест в Task 1 (`a limit of another household does not count`).

---

### Task 1: Правило и outside-limits на нём

**Files:**
- Modify: `src/modules/bill/limited-categories.ts` — `lineTargetSql`, `outsideLimitsLine` на нём
- Modify: `src/modules/bill/index.ts` — экспорт `lineTargetSql`, `SqlFragment`
- Create: `src/modules/bill/limited-categories.int-spec.ts` — таблица правила
- Modify: `src/modules/bill/bill-outside-limits.int-spec.ts` — новые кейсы с группами

**Interfaces:**
- Produces:
  - `lineTargetSql(line: string, householdId: string, period: { from: SqlFragment; to: SqlFragment }): SqlFragment` — скалярное выражение `text`: `'category:' || id`, `'group:' || id` или `NULL`. `line` — алиас строки `bill_sub_categories` (код, не ввод). Категорию позиции выражение находит само (подзапрос к `categories` по `line.category_id`), вызывающему не нужен join. `from`/`to` — SQL-выражения дат со своими параметрами (`{ sql: '?', params: [start] }` или `{ sql: bucketExpr, params: [] }`); каждое подставляется в SQL один раз (через внутренний `SELECT … AS p_from, … AS p_to`), параметры в порядке появления.
  - `outsideLimitsLine(line, householdId, range: { start: string; end: string }): SqlFragment` — прежняя сигнатура, теперь `(<lineTargetSql> IS NULL)`.
  - Экспорт из `bill/index.ts`: `lineTargetSql`, `SqlFragment` (type) — в дополнение к `limitedCategoryIdsSql`, который остаётся до Task 2 (его ещё читает отчёт).

- [ ] **Step 1: Написать падающий int-тест** `limited-categories.int-spec.ts`. Бюджет, категории `Bread`, `Cat`, `Free`; группы `Pets`, `Food`. Хелпер `target(lineId, from, to)` выполняет `SELECT <lineTargetSql('l', hid, …)> AS t FROM bill_sub_categories l WHERE l.id = ?` и возвращает `t`. Лимиты — прямым insert в `category_limits` (`category_id` или `group_id`, `MONTHLY`, `effective_from`/`effective_to`), ручная группа — `update bill_sub_categories set group_id = ?`. Период проверки `'2026-10-01'..'2026-11-01'`, позиции в чеке `2026-10-10`. `it.each`-таблица:
  - `manual group with a limit wins over a category limit` — Bread с лимитом, ручная Pets с лимитом → `'group:<pets>'`.
  - `manual group without a limit → category limit` — Bread с лимитом, ручная Pets без лимита → `'category:<bread>'`.
  - `manual group without a limit, category without one → null`, даже если группа категории Food с лимитом → `null`.
  - `category limit` — Bread с лимитом, без ручной → `'category:<bread>'`.
  - `group of the category with a limit` — Bread в Food (`categories.group_id`), лимит Food → `'group:<food>'`.
  - `group-only line` — без категории, ручная Pets с лимитом → `'group:<pets>'`.
  - `no category, no group → null`; `category without limit and group → null`.
  - `both a category and its group limited in the period → category` — лимит Bread закрыт `2026-10-15`, лимит Food с `2026-10-15` → `'category:<bread>'`.
  - `a limit ending at the period start does not count` (`effective_to = '2026-10-01'`) → `null`; `a limit starting at the period end does not count` (`effective_from = '2026-11-01'`) → `null`.
  - `a limit of another type counts` — у Bread только `QUARTERLY` с `2026-10-01` → `'category:<bread>'`.
  - `category moved into a limited group later → group` — чек `2026-10-10`, затем `update categories set group_id = food`, лимит Food → `'group:<food>'`.
  - `a limit of another household does not count` — лимит на Bread вставлен с `household_id` другого бюджета (FK `household_id` и `category_id` не проверяет их совпадение) → `null`.
- [ ] **Step 2: Запустить** `npm run test:e2e -- src/modules/bill/limited-categories.int-spec.ts` — FAIL: `lineTargetSql` не экспортирован.
- [ ] **Step 3: Реализовать** `lineTargetSql` по шагам из Global Constraints (`CASE` с тремя `EXISTS` по `category_limits`, `household_id = ?` в каждом); `outsideLimitsLine` через него. Обновить шапку файла: «the one rule of which limit a bill line counts against (HAN-196)».
- [ ] **Step 4: Запустить** тест из Step 1 — PASS.
- [ ] **Step 5: Добавить кейсы в** `bill-outside-limits.int-spec.ts` (в отдельном `describe('with groups (HAN-196)')` со своими категориями и чеками в `2026-10`, чтобы не менять ожидания существующих тестов; убрать за собой в `finally`/`afterAll`):
  - `a line of a category in a limited group is not outside` — чек с такой позицией отсутствует в `list()`, `other_total` не растёт.
  - `a line with a manual group with a limit is not outside, even without a category`.
  - `a line with a manual group without a limit and a category without one is outside` — в списке, `other_amount` = сумма позиции.
  Существующий `a limit of a group does not hide outside lines` остаётся как есть (группа без категорий — ничего не скрывает).
- [ ] **Step 6: Запустить** `npm run test:e2e -- src/modules/bill/bill-outside-limits.int-spec.ts` — PASS, в том числе все старые кейсы.
- [ ] **Step 7: Коммит** `feat(bill): one rule of which limit a bill line counts against (HAN-196)`.

### Task 2: Отчёт на правиле

**Files:**
- Modify: `src/modules/category-limit/limit-report.queries.ts` — `fetchSpent` с целью, `PERIOD_LENGTH`, `parseTargetKey`; `readLimits` без `limitedCategoryIds`
- Modify: `src/modules/category-limit/limit-report.ts` — `SpentRow.target`, `periodFacts`, `otherSpent`; убрать `limitedCategoryIds` из `LimitReportInput`
- Modify: `src/modules/category-limit/limit-report.service.ts` — не передавать `limitedCategoryIds`
- Modify: `src/modules/bill/limited-categories.ts`, `src/modules/bill/index.ts` — удалить `limitedCategoryIdsSql`
- Modify: `src/modules/category-limit/limit-report.spec.ts` — фикстура `spent(...)` на `target`
- Modify: `src/modules/category-limit/limit-report.int-spec.ts` — новые кейсы; в `a limit and a mark of a group do not change the report` убрать проверку `read.limitedCategoryIds` (поля больше нет), остальное без изменений

**Interfaces:**
- Consumes: `lineTargetSql`, `SqlFragment` из `../bill` (Task 1); `LimitTarget` из `./limit-target`.
- Produces:
  - `SpentRow`: поле `category_id` заменяется на `target: LimitTarget | null`; остальное как было.
  - `parseTargetKey(key: string | null): LimitTarget | null` в `limit-report.queries.ts` — `'category:<id>'`/`'group:<id>'`; иное значение — `throw new Error`.
  - `PERIOD_LENGTH: Record<LimitPeriodType, string>` = `MONTHLY: '1 month'`, `QUARTERLY: '3 months'`, `SEMI_ANNUAL: '6 months'`, `YEARLY: '1 year'`; конец периода позиции = `(${bucket} + interval '<length>')::date`.
  - `Limits` = `{ versions, stops }`.

- [ ] **Step 1: Написать падающие кейсы** в `limit-report.int-spec.ts` (`describe('the line rule (HAN-196)')`, ручная группа — `update bill_sub_categories set group_id = ? where id = ?` по id из `bill(...).lines`, группы и лимиты групп — insert как в `a limit and a mark of a group…`):
  - `a line with a manual group with a limit leaves the row of its category` — Food MONTHLY 100, позиции Food 30 и Food 20 (ручная Pets с лимитом) → строка Food `spent: 30`, `other_spent` без этих 20.
  - `a line of a category in a limited group is not in other_spent` — категория без лимита в группе с лимитом, позиция 15 → `other_spent` не включает 15; строк категорий не прибавилось.
  - `a manual group without a limit keeps the line in its category` — Food 100, ручная Pets без лимита → `spent` включает позицию.
  - `a past chain period counts by the limits of that period` — Food MONTHLY 100 с `2026-09-01`; позиция Food 40 с ручной Pets в сентябре; лимит Pets только с `2026-10-01`; отчёт октября → `carried_in: 60` (сентябрьская позиция была в Food). Второй вариант: лимит Pets с `2026-09-01` → `carried_in: 100`.
  - `a quarterly report counts a manual group limited in one month of the quarter` — Food QUARTERLY 300 с `2026-10-01`, Pets MONTHLY только `2026-11-01..2026-12-01`, позиция Food 50 с ручной Pets в октябре → квартальный отчёт Q4: строка Food `spent` без 50.
  - `other_spent equals the outside-limits total` — на данных из кейсов выше `report(...).other_spent` = `listBillsOutsideLimits(...).other_total` за тот же период (`BillCrudService` взять из модуля теста или собрать как в `bill-outside-limits.int-spec.ts`).
- [ ] **Step 2: Запустить** `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts` — FAIL на новых кейсах.
- [ ] **Step 3: Реализовать.** `fetchSpent`: `lineTargetSql('l', householdId, { from: { sql: bucket, params: [] }, to: { sql: '(' + bucket + " + interval '" + PERIOD_LENGTH[type] + "')::date", params: [] } })`, выбрать как `target`, `GROUP BY target, l.category_id, l.sub_category_id, bucket` (округление по подкатегории как раньше), результат — `target: parseTargetKey(r.target)`; параметры фрагмента — в порядке появления в SQL. `periodFacts` — только строки с `target?.type === 'category'`, ключ по `target.id`. `otherSpent` — строки периода отчёта с `target === null`. Удалить `limitedCategoryIds` из `readLimits`, `Limits`, `LimitReportInput`, сервиса и `limitedCategoryIdsSql` из bill. Обновить комментарии `readLimits`/`fetchSpent` («groups … until HAN-197» → правило HAN-196).
- [ ] **Step 4: Обновить unit-фикстуру** `limit-report.spec.ts`: `spent(...)` строит `target: category_id === null ? null : { type: 'category', id: category_id }`; добавить `it('a spent row with a group target counts neither in a category nor in other_spent')`.
- [ ] **Step 5: Запустить** `npm test -- limit-report` и `npm run test:e2e -- src/modules/category-limit` — PASS, все старые кейсы без правок ожиданий.
- [ ] **Step 6: Проверить план запроса** на данных int-теста: `EXPLAIN` запроса `fetchSpent` (вывести из теста временно или через `psql`) — подзапросы к `category_limits` идут по индексам `household_id, category_id|group_id, effective_from`, не `Seq Scan` на каждую позицию. Если `Seq Scan` — на маленькой таблице это нормально; зафиксировать вывод в описании PR.
- [ ] **Step 7: Полная проверка** `npm run verify` и `npm run test:e2e` — всё зелёное; `npm run migration:drift` чистый.
- [ ] **Step 8: Коммит** `feat(limits): the report counts each line by the line rule (HAN-196)`.
