# HAN-245 Bill line order Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Позиции чека приходят в порядке ввода при создании, правке и каждом чтении; порядок старых чеков восстановлен миграцией.

**Architecture:** Новая колонка `bill_sub_categories.position` (с 0). Сортировка `position, id` задана на связи `Bill.billSubCategories`, поэтому действует во всех чтениях через `populate`; прямой `find` в `editLines` сортирует сам. Все записи ставят номер, равный индексу в массиве.

**Tech Stack:** NestJS, MikroORM 7 (PostgreSQL 16), Jest (`npm test` — `*.spec.ts`; `npm run test:e2e` — `*.int-spec.ts` / `*.e2e-spec.ts` на реальной БД), Squawk.

**Spec:** `docs/superpowers/specs/2026-12-15-han-245-bill-line-order-design.md`

## Global Constraints

- Формат ответа API не меняется: поля `position` в DTO нет. Правок фронта нет.
- Колонка: `position`, `int not null default 0`, счёт с 0. Индекса и уникального ограничения нет.
- Порядок задаёт массив `items` запроса; прежние номера не сохраняются.
- Миграция меняет только `position`. Существующие миграции не редактировать.
- База для int/e2e: контейнеры `accounting_test_postgres` (5433) и `accounting_test_redis` (6380); если остановлены — `docker start accounting_test_postgres accounting_test_redis`. Ниже `E2E` = `DB_PORT=5433 REDIS_PORT=6380 npm run test:e2e --`. Прогон пересоздаёт только базу `accounting_e2e`. Базу `accounting` на 5432 не трогать.
- Коммиты с `(HAN-245)` и строкой `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- Чек, сохранённый старой версией во время деплоя (у всех позиций 0): порядок одинаков при каждом чтении — Task 1.
- `PUT` только с перестановкой тех же позиций: порядок меняется, сумма ручного чека нет — Task 2.
- `PUT` без `items` (дата, магазин): порядок в ответе и в GET прежний — Task 1.
- Удаление позиции из середины вместе с добавлением новой: без дыр и совпадений, новая последняя — Task 2.
- Позиции с одинаковым названием и подкатегорией, но разной суммой: не меняются местами — Task 2.

---

### Task 1: Колонка, миграция и чтение по порядку

**Files:**
- Create: `src/migrations/Migration20261215120000_AddBillLinePosition.ts`
- Create: `test/bill-line-position-migration.int-spec.ts`, `src/modules/bill/bill-line-order.int-spec.ts`
- Modify: `src/entities/bill-sub-category.entity.ts`, `src/entities/bill.entity.ts`, `src/migrations/.snapshot-accounting.json`
- Modify: `src/modules/bill/bill-crud.service.ts` (`editLines`), `src/modules/household/household-copy-columns.ts`
- Test: `src/modules/household/household-copy.int-spec.ts`

**Interfaces:**
- Produces: `BillSubCategory.position: number` (по умолчанию 0); `Bill.billSubCategories` загружается в порядке `position asc, id asc`.
- Produces: в `bill-line-order.int-spec.ts` помощники `crud()` (собрать `BillCrudService` как в `bill-update.int-spec.ts`) и `names(items: { raw_name: string }[]): string[]`.

- [ ] **Step 1: Падающий тест миграции.** По образцу `test/default-category-groups-migration.int-spec.ts`: транзакция с откатом, `migration.up()`, выполнить `getQueries()`. В начале теста `alter table bill_sub_categories drop column if exists position` — база уже смигрирована.
  - `it('numbers the lines of each bill from 0 in the order they were saved')`: два чека, вставки вперемежку отдельными `insert`: A `Milk`, B `Soap`, A `Bread`, A `Apples`, B `Brush`. После миграции:

    ```ts
    expect(await positions(a)).toEqual([['Milk', 0], ['Bread', 1], ['Apples', 2]]);
    expect(await positions(b)).toEqual([['Soap', 0], ['Brush', 1]]);
    ```

  - `it('changes nothing but the position')`: `select * from bill_sub_categories where bill_id = ? order by id` до и после совпадают, если из строк «после» убрать `position`.

- [ ] **Step 2: Падающие тесты чтения** в `bill-line-order.int-spec.ts`. Чек на три позиции вставить через SQL с явными номерами в «неправильном» физическом порядке: `Apples` 2, `Milk` 0, `Bread` 1. Ожидаемый порядок везде `['Milk', 'Bread', 'Apples']`.
  - `'getBill answers lines by position'`;
  - `'listDrafts answers lines by position'` — чек `draft`;
  - `'findDraftByImageHash answers items by position'` — `draft` с `image_sha256`; у элементов поле `name`;
  - `'an update without items keeps the order'` — `updateBill(id, householdId, { bill_date: '2026-05-20' })`: порядок в ответе и в следующем `getBill`;
  - `'lines without positions keep one order'` — пять позиций с `position` 0: два `getBill` и ответ `updateBill` без `items` дают id в порядке `select id … order by id`.

- [ ] **Step 3: Падающий тест копии** в `household-copy.int-spec.ts`: `'copies the order of lines'`. Добавить чеку `s.c2` позиции `B` (номер 2) и `A` (номер 1); у исходной `item` номер 0. В копии `select raw_name … order by position` → `['item', 'A', 'B']`, номера `[0, 1, 2]`.

- [ ] **Step 4:** `E2E "bill-line-position-migration|bill-line-order|household-copy"` → FAIL: нет модуля миграции и колонки `position`.

- [ ] **Step 5: Миграция.** `up()` в одной транзакции (`isTransactional` не менять). Комментарий над классом: зачем колонка, почему `default 0` (старая версия пишет во время деплоя) и почему заполнение нельзя повторить (обновление строк меняет `ctid`).

  ```sql
  set local lock_timeout = '5s';
  set local statement_timeout = '60s';
  -- squawk-ignore prefer-bigint-over-int
  alter table "bill_sub_categories" add column "position" int not null default 0;
  update "bill_sub_categories" l
    set "position" = n.position
    from (select id, row_number() over (partition by bill_id order by ctid) - 1 as position
            from "bill_sub_categories") n
   where n.id = l.id and n.position <> 0;
  ```

  Комментарий `squawk-ignore` — внутри той же строки `addSql`, как в `Migration20261211120000_AddGroupLimitTarget.ts`. `down()`: те же таймауты и `drop column if exists "position"`.

- [ ] **Step 6: Сущности и чтение.**
  - `BillSubCategory`: `@Property({ type: 'integer', nullable: false, default: 0 }) position = 0;` с комментарием: место позиции в чеке, с 0.
  - `Bill.billSubCategories`: объектная форма `@OneToMany` с `orderBy: { position: 'asc', id: 'asc' }`.
  - `editLines`: тот же `orderBy` в `em.find`.
  - `COPIED_COLUMNS.bill_sub_categories`: добавить `'position'`.

- [ ] **Step 7:** Обновить снимок по разделу README «Schema drift» на временной базе: `DB_PORT=5433 DB_NAME=accounting_drift_test`, `npm run migration:fresh`, затем `npm run migration:drift` → без расхождений. В `git diff` снимка — только колонка `position`. Временную базу удалить.

- [ ] **Step 8:** Команда из Step 4 → PASS. `npm run type-check` → без ошибок.

- [ ] **Step 9:** Commit `fix(bill): read bill lines in a stored order (HAN-245)`, затем `MIGRATIONS_BASE=origin/dev npm run migrations:lint` → без замечаний (скрипт сравнивает коммиты).

### Task 2: Номер при каждой записи

**Files:**
- Modify: `src/modules/bill/bill-crud.service.ts` (`toBillItems`, `createDraftFromParsed`, `applyItems`), `src/modules/bill/manual-batch-lines.ts` (`addRowLines`)
- Test: `src/modules/bill/bill-line-order.int-spec.ts`, `src/modules/bill/manual-bill-batch.int-spec.ts`

**Interfaces:**
- Consumes: `BillSubCategory.position`, `crud()`, `names()` из Task 1.

- [ ] **Step 1: Падающие тесты** в `bill-line-order.int-spec.ts`. Каждый сверяет порядок в ответе записи, в следующем `getBill` и номера в базе (`0..n-1`).
  - `'createBill keeps the order of items'`: подкатегории `Milk`, `Bread`, `Apples`, `Soap`, `Brush` в этом порядке.
  - `'two lines alike but for the amount keep their places'`: три позиции одной подкатегории с суммами `[3, 1, 2]` → суммы в том же порядке.
  - `'a draft from a photo keeps the receipt order'`: `createDraftFromParsed` с пятью позициями и `source`; порядок в `getBill`, `listDrafts` и `findDraftByImageHash`.
  - `'confirm keeps the order of items'`: подтвердить этот черновик теми же id.
  - `'an update puts a new line last and closes the gap'`: из `Milk, Bread, Apples` отправить `Milk, Apples, новая Soap` → `['Milk', 'Apples', 'Soap']`, номера `[0, 1, 2]`.
  - `'an update can reorder lines and keeps the total'`: ручной чек, те же id в порядке `Apples, Milk, Bread`, без `total_amount` → новый порядок, `total_amount` прежний.

- [ ] **Step 2: Падающий тест пакета** в `manual-bill-batch.int-spec.ts`: `'keeps the order of parts'`. Строка на 6 с частями `note` `C`, `A`, `B` и суммами 3, 1, 2 → `select raw_name, position … order by position` даёт `[['C', 0], ['A', 1], ['B', 2]]`.

- [ ] **Step 3:** `E2E "bill-line-order|manual-bill-batch"` → новые тесты падают: в базе все номера 0. Тесты Task 1 проходят.

- [ ] **Step 4: Реализация.** `position` = индекс: второй аргумент `map` в `toBillItems` и `applyItems` (и для существующих, и для новых строк); `entries()` в `createDraftFromParsed` и в `addRowLines` (индекс части внутри строки, не `part.index` — это номер строки пакета).

- [ ] **Step 5:** Команда из Step 3 → PASS.

- [ ] **Step 6:** `npm run verify` → PASS; полный `E2E` → PASS.

- [ ] **Step 7:** Commit `fix(bill): save the place of every bill line (HAN-245)`.

## После выполнения

Ветка: push и PR в `dev` с `Fixes HAN-245` — только по согласию владельца. В описании PR отметить: восстановление порядка старых чеков приблизительное.
