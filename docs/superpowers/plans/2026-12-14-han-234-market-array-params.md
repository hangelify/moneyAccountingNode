# HAN-234 + HAN-102 Market array params Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Список магазинов и фильтр списков счетов по магазину отвечают 200, а не 500.

**Architecture:** Массивы больше не передаются в `ANY(?)`. Id идут литералом `uuid[]` через `uuids()`, переехавший в `src/common/utils`; имена — по плейсхолдеру на значение в общем `listWhere`.

**Tech Stack:** NestJS, MikroORM (PostgreSQL), Jest (`npm test` — `*.spec.ts`; `npm run test:e2e` — `*.int-spec.ts` / `*.e2e-spec.ts` на реальной БД).

**Spec:** `docs/superpowers/specs/2026-12-14-han-234-market-array-params-design.md`

## Global Constraints

- Формат ответа, порядок магазинов и смысл `bill_count` (только подтверждённые, не удалённые чеки) не меняются.
- `market_names` сравнивается без учёта регистра.
- Имена не склеиваются в литерал массива. Миграций и правок фронта нет.
- База для int/e2e: контейнер `accounting_test_postgres`, порт 5433. Ниже `E2E` = `DB_PORT=5433 REDIS_PORT=6380 npm run test:e2e --`. Прогон пересоздаёт только базу `accounting_e2e`.
- Коммиты с `(HAN-234)` / `(HAN-102)` и строкой `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- Имя с кавычкой и запятой (`O'Neill, "Best"`) находит свой чек — Task 3.
- Имя в другом регистре, в том числе два написания одного магазина сразу: чек один раз — Task 3.
- Фильтр в списке с дополнительными параметрами (по категории): порядок параметров не сбит — Task 3.
- Черновики, дубликаты и удалённые чеки не попадают в `bill_count` — Task 2 и тест дубликатов.
- Бюджет без магазинов по-прежнему отвечает `[]` — Task 2.

---

### Task 1: `uuids()` в общих утилитах

**Files:**
- Create: `src/common/utils/uuid-array.ts`, `src/common/utils/uuid-array.spec.ts`
- Modify: `src/modules/bill/bill-move-checks.ts`, `src/modules/bill/bill-move.service.ts`
- Delete: `src/modules/bill/bill-move-checks.spec.ts` (в нём только тесты `uuids`)

**Interfaces:**
- Produces: `uuids(ids: (string | null)[]): string` — литерал `uuid[]`; бросает `Error` на не-uuid.

- [ ] **Step 1:** `git mv` спеки в `uuid-array.spec.ts`, импорт `from './uuid-array'`. Тесты не меняются.
- [ ] **Step 2:** `npm test -- uuid-array` → FAIL, модуль не найден.
- [ ] **Step 3:** Перенести функцию с её комментарием без изменений; в двух файлах `bill` импортировать из `../../common/utils/uuid-array`, убрать лишний импорт `isUUID`.
- [ ] **Step 4:** `npm test -- uuid-array` → 2 passed; `npm run type-check` → без ошибок; `E2E bill-move` → PASS.
- [ ] **Step 5:** Commit `refactor(common): share the uuid array literal helper (HAN-234)`.

### Task 2: Список магазинов (HAN-234)

**Files:**
- Modify: `src/modules/market/market.service.ts` (`listMarkets`)
- Test: `src/modules/market/market-names.int-spec.ts`, `test/household-isolation.e2e-spec.ts`, `src/modules/bill/bill-duplicates.int-spec.ts`

**Interfaces:**
- Consumes: `uuids()` из Task 1.

- [ ] **Step 1: Падающие тесты.**
  - `market-names.int-spec.ts`: `it('lists live markets with their confirmed bill counts, most used first')`. Магазины `Lidl`, `Aldi`, `Rewe`, удалённый `Metro`, магазин другого бюджета. Чеки через `insert into bills (id, amount, bill_date, household_id, market_id, status, deleted_at)`: Aldi — 2 подтверждённых; Rewe — 1 подтверждённый, 1 `draft`, 1 удалённый; Lidl — нет. Чеки обоих бюджетов удалять в `beforeEach`/`afterAll` до магазинов.

    ```ts
    expect(list.map((m) => [m.name, m.bill_count])).toEqual([
      ['Aldi', 2],
      ['Rewe', 1],
      ['Lidl', 0],
    ]);
    ```

  - Там же: `it('lists no markets for a household without any')` → `[]`.
  - `household-isolation.e2e-spec.ts`: вернуть `'markets'` в `it.each([...])('%s: the list contains only own records')`, удалить `it.skip` и комментарий о баге.
  - `bill-duplicates.int-spec.ts`, `'the market bill count counts the receipt once'`: убрать `spyOn` и комментарий, вызвать `services().markets.listMarkets(householdId)`; проверка прежняя (`bill_count` = 1).
- [ ] **Step 2:** `E2E "market-names|household-isolation|bill-duplicates"` → падают три теста со списком магазинов: `malformed array literal`, `syntax error` и 500. Тест пустого бюджета проходит сразу: он закрепляет текущее поведение.
- [ ] **Step 3:** В `listMarkets`: `market_id = ANY(?::uuid[])`, параметр `uuids(markets.map((m) => m.id))`.
- [ ] **Step 4:** Та же команда → PASS; `npm test -- market.service`: если id-заглушки `m1`/`m2` отклоняются `uuids()`, заменить их в тесте настоящими uuid → PASS.
- [ ] **Step 5:** Commit `fix(market): list markets with an explicit uuid array (HAN-234)`.

### Task 3: Фильтр `market_names` (HAN-102)

**Files:**
- Modify: `src/modules/bill/bill-list-query.ts` (`listWhere`), `src/modules/bill/dto/list-bills-query.dto.ts` (описание)
- Test: `src/modules/bill/bill-queries.int-spec.ts`, `src/modules/bill/bill-by-category.int-spec.ts`, `src/modules/bill/bill-crud.service.spec.ts`

- [ ] **Step 1: Падающие тесты.**
  - `bill-queries.int-spec.ts`: снять `it.skip` и комментарий о баге у `'filters by market name'`. Чеку 777 бюджета `other` дать магазин `O'Neill, "Best"` (`other`), сохранить `otherHouseholdId` и id чека. Добавить:
    - `'filters by several market names'`: `['Lidl', 'Kaufland']` → `[april2, march5]`, `meta.total` 2;
    - `'ignores case in market names'`: `['LIDL', 'lidl']` → `[april2, march5]`, `meta.total` 2;
    - `'takes quotes and commas in a market name'`: `['Nobody', 'O\'Neill, "Best"']` в `other` → только чек 777.
  - `bill-by-category.int-spec.ts`: `'filters by market name'` — вставить магазин `Spar`, привязать к `b.b1`; `list({ ...OCTOBER, market_names: ['spar', 'Lidl'] })` → `ids` = `[b.b1]`, `category_total` 30.
  - `bill-crud.service.spec.ts`: ожидать `lower(m.name) IN (lower(?))` и `lower(m.name) IN (lower(?), lower(?))`; в `params` каждое имя отдельным элементом.
- [ ] **Step 2:** `npm test -- bill-crud.service` и `E2E "bill-queries|bill-by-category"` → новые тесты падают на прежнем SQL.
- [ ] **Step 3:** В `listWhere`: `lower(m.name) IN (lower(?), …)` по образцу `source`, `params.push(...names)`. В описании DTO «exact, case-sensitive» → «exact, case-insensitive».
- [ ] **Step 4:** Обе команды → PASS. `grep -rnF "ANY(?)" src --include='*.ts'` → нет SQL-запросов (допустим только комментарий у `source`).
- [ ] **Step 5:** Commit `fix(bill): filter bills by market name, ignoring case (HAN-102)`.

### Task 4: Полная проверка

- [ ] **Step 1:** `npm run verify` → exit 0.
- [ ] **Step 2:** `E2E` целиком → exit 0. Если падает только `categories_household_id_index`, это известный нестабильный HAN-138: повторить прогон и указать это в отчёте.
