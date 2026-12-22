# HAN-197 Отчёт с группами: строки групп и перенос остатка — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** отчёт лимитов показывает строку на каждый лимит группы (с переносом остатка, «не переносить», раскрытием по категориям), `PUT …/groups/:groupId/carry-over` отвечает строкой группы, а запрос трат применяет правило HAN-196 к свёрнутым строкам, а не к каждой позиции.

**Architecture:** цепочки переноса (`limit-chain.ts`) и сборка отчёта ключуются целью лимита `type:id` — категории и группы идут одним кодом. `fetchSpent` сначала сворачивает позиции по `(bucket, l.group_id, l.category_id, l.sub_category_id)` без округления, затем применяет `lineTargetSql` к свёрнутой строке и округляет снаружи как раньше. Отчёт получает массив `groups[]` рядом с неизменным `categories[]`.

**Tech Stack:** NestJS, MikroORM (PostgreSQL, сырой SQL), Jest: `npm test` — unit `*.spec.ts`; `npm run test:e2e -- <путь>` — `*.int-spec.ts` и `*.e2e-spec.ts` на настоящей БД.

**Spec:** `docs/superpowers/specs/2026-12-12-han-197-group-report-rows-design.md`

## Global Constraints

- Строки групп — отдельный массив `groups[]`; `categories[]` сохраняет все прежние поля и порядок (по имени, затем id), добавляется только `target`.
- Раскрытие группы — траты группы в периоде отчёта по категории самой траты; траты без категории — элемент `category_id: null`; сумма `categories[].spent` раскрытия = `spent` группы до цента.
- Удалённые группы (`category_groups.deleted_at IS NOT NULL`) не показываются ни в одном периоде.
- `total` — по `categories[]` и `groups[]` с `base_limit !== null`; каждая трата ровно в одной цели. `other_spent` не меняется.
- Правило «куда считается позиция» — только `lineTargetSql` в `src/modules/bill/limited-categories.ts`, его не менять.
- Округление трат: `ROUND(SUM(...), 2)` по `(target, category_id, sub_category_id, bucket)`, как сейчас; внутренняя свёртка без округления.
- Эндпоинт категорий `PUT …/:categoryId/carry-over` не меняется. Миграций нет, `migration:drift` чистый.
- Swagger отмечает: группы, ручные группы позиций и состав групп читаются по текущему состоянию, и для прошлых периодов тоже.

## Review Focus

1. Архивная (удалённая) категория в раскрытии группы — элемент с `category_archived: true`, траты учтены в факте группы — тест в Task 4.
2. Лимит группы в другой валюте без курса — строка есть, `base_limit: null`, в `total` не входит — тест в Task 4.
3. У группы только квартальный лимит, отчёт месячный: строки группы нет, её траты не попадают в `other_spent` (правило HAN-196) — тест в Task 4.
4. Группу удалили: её нет ни в текущем, ни в прошлом отчёте, а её бывшие траты ушли в категории/«Прочие» (ссылки очищены HAN-199/191) — тест в Task 4.
5. Строка трат группы без курса: `unconverted_lines` у группы и у элемента раскрытия, в прошлом периоде — `carry_incomplete: true` — тест в Task 4.

---

### Task 1: Цепочки и сборка отчёта на цели лимита

Чистый рефакторинг: ответ отчёта без групп не меняется, кроме нового поля `target` у строк категорий.

**Files:**
- Modify: `src/modules/category-limit/limit-target.ts` — `targetKey`, `NamedLimitTarget`
- Modify: `src/modules/category-limit/limit-chain.ts`
- Modify: `src/modules/category-limit/limit-report.ts`
- Modify: `src/modules/category-limit/limit-report.queries.ts` — `readLimits` отдаёт `target`
- Modify: `src/modules/category-limit/limit-report.service.ts` — `targetInfo`, ключи
- Modify: `src/modules/category-limit/dto/limit-report.dto.ts` — `target` у `LimitReportCategoryDto`
- Test: `src/modules/category-limit/limit-report.spec.ts`

**Interfaces:**
- Produces:
  - `limit-target.ts`: `targetKey(t: LimitTarget): string` → `` `${t.type}:${t.id}` `` (тот же формат, что ключ `lineTargetSql`); `type NamedLimitTarget = LimitTarget & { name: string }`.
  - `limit-chain.ts`: `ReportVersion` и `CarryStop` несут `target: LimitTarget` вместо `category_id`. `periodKey(key: string, type, start)` — первый аргумент теперь `targetKey`. `byTarget(versions): Map<string, ReportVersion[]>` (заменяет `byCategoryId`). `chainPeriods(...)` возвращает `Map<string /* targetKey */, ChainPeriod[]>`. Логика цепочек не меняется.
  - `limit-report.ts`: `ReportTargetInfo { target: LimitTarget; name: string; archived: boolean }`; `LimitReportInput.targets: Map<string, ReportTargetInfo>` (заменяет `categories`); `LimitReportCategory.target: NamedLimitTarget`; `periodFacts` ключует любой тип цели через `periodKey(targetKey(row.target), …)`. В этой задаче строки строятся только для целей-категорий (цепочки групп сюда ещё не приходят).
  - `LimitReportCategoryDto.target: LimitTargetDto` (класс из `dto/category-limit.dto.ts`).

- [ ] **Step 1: Перевести фикстуры unit-тестов** `limit-report.spec.ts`: `version(id, category_id, …)` и `stop(category_id, …)` строят `target: { type: 'category', id }`; `chains.get('food')` → `chains.get('category:food')`; `input().categories` → `targets: new Map([['category:food', { target: { type: 'category', id: 'food' }, name: 'Food', archived: false }]])`. В `reports a fresh period` ожидаемая строка получает `target: { type: 'category', id: 'food', name: 'Food' }`. Добавить тест `chainPeriods keeps a category and a group with the same id apart`: версии `{type:'category', id:'x'}` и `{type:'group', id:'x'}` → два ключа `category:x`, `group:x`, у каждого своя цепочка.
- [ ] **Step 2: Запустить** `npm test -- src/modules/category-limit/limit-report.spec.ts` — FAIL (типы/ключи).
- [ ] **Step 3: Реализовать** интерфейсы выше. `readLimits` пока читает только версии категорий, как сейчас, и маппит строку SQL в `ReportVersion` с `target: { type: 'category', id: category_id }` (`VersionRow` = `ReportVersion & { name; archived }`); отметки — так же. `categoryInfo` в сервисе → `targetInfo(versions): Map<string, ReportTargetInfo>`. `categoryRow` в сервисе ищет строку по `c.target.id === categoryId`.
- [ ] **Step 4: Запустить** `npm test -- src/modules/category-limit` и `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts` — PASS (int-тесты без правок; `toEqual` целых отчётов сравнивает два отчёта между собой).
- [ ] **Step 5: Commit** `refactor(limits): carry chains keyed by the limit target (HAN-197)`.

### Task 2: Нагрузочный замер (до изменения запроса)

**Files:**
- Create: `src/modules/category-limit/limit-report.bench.int-spec.ts`

**Interfaces:**
- Consumes: `LimitReportService.report` (Task 1).

- [ ] **Step 1: Написать замер**, запускаемый только при `LIMIT_REPORT_BENCH=1` (`const run = process.env.LIMIT_REPORT_BENCH ? describe : describe.skip`). Данные — одним-двумя `INSERT … SELECT generate_series`: бюджет; 30 категорий, из них 20 разложены по 4 группам; лимит `MONTHLY` с `2024-01-01` на каждую из 4 групп и на 5 категорий без группы; ~20 000 подтверждённых позиций равномерно с `2024-01-01` по `2026-11-30` по всем 30 категориям, 5 % позиций — с ручной группой. Замер: прогрев + медиана 5 вызовов `reports.report(hid, MONTHLY, '2026-11-15')`; затем `EXPLAIN (ANALYZE, BUFFERS)` SQL-запроса `fetchSpent` — SQL и параметры перехватить `jest.spyOn` на `execute` соединения (вызов, чей SQL содержит `bill_sub_categories l`). Вывести в консоль медиану и план. Утверждений о времени нет; одно `expect`: `r.categories.length === 5` (5 категорий с лимитом; строки групп добавит Task 4). Уборка — как в `limit-report.int-spec.ts`.
- [ ] **Step 2: Запустить** `LIMIT_REPORT_BENCH=1 npm run test:e2e -- src/modules/category-limit/limit-report.bench.int-spec.ts` — PASS; медиану и план («до») сохранить для описания PR (вне репозитория). Без флага файл — skipped.
- [ ] **Step 3: Commit** `test(limits): opt-in load check of the limits report (HAN-197)`.

### Task 3: `fetchSpent` — свёртка до правила и категория в строке трат

**Files:**
- Modify: `src/modules/category-limit/limit-report.queries.ts` — `fetchSpent`
- Modify: `src/modules/category-limit/limit-report.ts` — `SpentRow`
- Test: `src/modules/category-limit/limit-report.int-spec.ts`, `limit-report.spec.ts` (фикстура `spent`)

**Interfaces:**
- Produces: `SpentRow` получает `category_id: string | null`, `category_name: string | null`, `category_archived: boolean`. Сигнатура `fetchSpent` не меняется.

- [ ] **Step 1: Написать падающие int-тесты** в `describe('the line rule (HAN-196)')`:
  - `rounds as before when lines of one sub-category have different manual groups` — категория Food с лимитом, ручная группа Pets **без** лимита; три позиции одной подкатегории `0.333`, `0.333` (одна из них с ручной Pets), `0.334` → `row(r, food).spent === 1` (одна `ROUND(SUM)` на подкатегорию, а не на каждую свёртку).
  - Unit-фикстуры `spent()` в `limit-report.spec.ts` получают `category_id`/`category_name: null`/`category_archived: false` — только чтобы компилировалось.
- [ ] **Step 2: Запустить** `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts -t 'rounds as before'` — PASS на старом запросе: это страж округления для Step 3, он должен остаться зелёным после переписывания.
- [ ] **Step 3: Переписать `fetchSpent`** в два уровня, как в спеке («Как устроено» → «Чтение»): внутренний `SELECT` с `BUCKET`, `l.group_id, l.category_id, l.sub_category_id`, `SUM(l.amount * fx.factor) AS raw`, `COUNT(*) FILTER (WHERE fx.factor IS NULL) AS unconverted` и прежними `WHERE`/join'ами, `GROUP BY 1,2,3,4`; внешний — `lineTargetSql('s', …)` с периодом `[s.bucket, s.bucket + PERIOD_LENGTH)`, `LEFT JOIN categories c ON c.id = s.category_id`, `COALESCE(ROUND(SUM(s.raw), 2), 0)::text AS total`, `SUM(s.unconverted)::int`, `GROUP BY target, s.category_id, s.sub_category_id, s.bucket, c.name, c.deleted_at`. Порядок параметров: внутренние (`source`, `source`, `householdId`, `start`, `end`), затем параметры `lineTargetSql` — проверить по месту `?` в итоговом SQL.
- [ ] **Step 4: Запустить** `npm run test:e2e -- src/modules/category-limit/limit-report.int-spec.ts src/modules/bill/bill-outside-limits.int-spec.ts` и `npm test -- src/modules/category-limit` — PASS без правок ожиданий (в т.ч. `spent equals the spending breakdown total of the category to the cent`).
- [ ] **Step 5: Замер «после»:** `LIMIT_REPORT_BENCH=1 npm run test:e2e -- src/modules/category-limit/limit-report.bench.int-spec.ts`; в плане число выполнений подзапросов `category_limits` (`loops`) ≈ числу свёрнутых строк, а не позиций. Сохранить для PR.
- [ ] **Step 6: Commit** `perf(limits): apply the line rule to folded spending (HAN-197)`.

### Task 4: Строки групп в отчёте

**Files:**
- Modify: `src/modules/category-limit/limit-report.queries.ts` — `readLimits`
- Modify: `src/modules/category-limit/limit-report.ts` — `LimitReportGroup`, раскрытие, `total`
- Modify: `src/modules/category-limit/limit-report.service.ts`
- Modify: `src/modules/category-limit/dto/limit-report.dto.ts`, `decorators/api-responses.decorator.ts`
- Test: `limit-report.spec.ts`; Create: `src/modules/category-limit/limit-report-groups.int-spec.ts`; Modify: `limit-report.int-spec.ts` (тест `a limit and a mark of a group do not change the report` удалить — его заменяют тесты групп), `limit-report.bench.int-spec.ts` (ожидать 4 строки групп)

**Interfaces:**
- Consumes: Task 1 (`targetKey`, `byTarget`, `ReportTargetInfo`), Task 3 (`SpentRow.category_*`).
- Produces:
  - `LimitRowFigures` — общие поля строки: `limit_id, limit_amount, limit_currency, base_limit, carried_in, limit, spent, remaining, percent, carry_over, carry_incomplete, unconverted_lines, carries_to, carried_from`. `LimitReportCategory = LimitRowFigures & { category_id; category_name; category_archived; target }`.
  - `LimitReportGroupCategory { category_id: string | null; category_name: string | null; category_archived: boolean; spent: number; unconverted_lines: number }`.
  - `LimitReportGroup = LimitRowFigures & { target: NamedLimitTarget; categories: LimitReportGroupCategory[] }`.
  - `LimitReport.groups: LimitReportGroup[]` — по имени, затем id. Раскрытие — по убыванию `spent`, затем по имени, `category_id: null` последним.
  - DTO: `LimitReportGroupDto`, `LimitReportGroupCategoryDto`, `LimitReportDto.groups`; описание `groups`/раскрытия с пометкой про текущий состав групп.
  - `readLimits`: версии обоих видов — `LEFT JOIN categories c`, `LEFT JOIN category_groups g`, `WHERE … AND (cl.group_id IS NULL OR g.deleted_at IS NULL)`; `name = coalesce(c.name, g.name)`; `archived = c.deleted_at IS NOT NULL` (у групп `false`); отметки — обе колонки (`target` из той, что не NULL).

- [ ] **Step 1: Unit-тесты** в `limit-report.spec.ts` (`describe('groups')`), версия группы `g` 400 с `2026-01-01`:
  - `a group row folds its chain` — траты группы по 400 за 1–8 месяцы, 450 в сентябре, 100 в октябре (две категории `bread` 60, `milk` 40) → `groups[0]` `{ carried_in: -50, limit: 350, spent: 100, remaining: 250, target: { type: 'group', id: 'g', name: 'Groceries' } }`, `categories` = `[{bread, 60}, {milk, 40}]`.
  - `the breakdown sums to the group spent, uncategorized last` — строки `bread` 10, `null` 5, `cat` (чужая категория, ручная группа) 20 → раскрытие `[cat 20, bread 10, null 5]`, сумма = `spent` 35.
  - `total counts categories and groups once` — категория food 30 из 100 + группа 100 из 400 → `total { base_limit: 500, spent: 130 }`.
  - `a stop on a group period ends its chain` — `stop` группы на сентябрь → `carried_in: 0` в октябре.
- [ ] **Step 2: Int-тесты** `limit-report-groups.int-spec.ts` (каркас и хелперы — как в `limit-report.int-spec.ts`; группа и лимит группы — через `CategoryLimitService.createForGroup`, ручная группа — `update bill_sub_categories set group_id`; уборка удаляет и `category_groups`):
  - `group fact = lines of its categories`; `a manual-group line from a foreign category counts in the group and its breakdown, not in its category`; `a group-only line is the null breakdown entry`;
  - `carries the group balance over three months`; `sum of categories, groups and other_spent equals all spending of the period`;
  - `a report without groups is unchanged`: те же данные с группой без лимита — `groups: []`, `categories`/`total`/`other_spent` как без группы;
  - Review Focus 1–5 (архивная категория в раскрытии; лимит группы в USD без курса; только квартальный лимит группы в месячном отчёте; удалённая группа в текущем и прошлом периоде; позиция группы без курса).
- [ ] **Step 3: Запустить** unit и int — FAIL (`groups` нет).
- [ ] **Step 4: Реализовать** интерфейсы выше; сборщик строк — общий для обоих типов (одна функция `figuresOf(folded, carryOver, carriesTo)`), строки раскладываются по `target.type`.
- [ ] **Step 5: Запустить** `npm test -- src/modules/category-limit`, `npm run test:e2e -- src/modules/category-limit test/category-limits.e2e-spec.ts` — PASS.
- [ ] **Step 6: Commit** `feat(limits): the limits report lists group limits (HAN-197)`.

### Task 5: «Не переносить» для группы

**Files:**
- Modify: `src/modules/category-limit/limit-report.service.ts`, `category-limit.controller.ts`, `decorators/api-responses.decorator.ts`
- Test: `limit-report-groups.int-spec.ts`, `test/category-limits.e2e-spec.ts`

**Interfaces:**
- Consumes: Task 4 (`LimitReportGroupDto`), `carry-stops.ts` (`assertLimitAt`, `insertCarryStop`, `deleteCarryStop` с `target` группы — уже есть).
- Produces:
  - `LimitReportService.setGroupCarryOver(householdId: string, userId: string, groupId: string, dto: SetCarryOverDto, now?: Date): Promise<LimitReportGroupDto>`; `setCarryOver` (категория) — прежняя сигнатура. Оба — через приватный общий метод на `LimitTarget` (проверки периода, отметка, строка периода `carries_to` или отмеченного).
  - `PUT /households/:hid/category-limits/groups/:groupId/carry-over` (`ParseUUIDPipe`, тело `SetCarryOverDto`, 200 → `LimitReportGroupDto`); декоратор `ApiSetGroupCarryOverResponses` (404: группа не найдена/удалена или нет лимита типа на начало периода).

- [ ] **Step 1: Int-тесты** (`describe('group carry-over')`): `marks and unmarks, idempotent; answer is the next period row` (сентябрь 450 из 400 → октябрь `limit` 350; отметить сентябрь → октябрь 400; снять → 350); `400 for a future period`; `404 for a deleted group`; `404 for a group of another household`; `404 without a limit of the type then`.
- [ ] **Step 2: e2e** в `test/category-limits.e2e-spec.ts`: группа с лимитом → `GET report` содержит её в `groups`; `PUT …/groups/:id/carry-over` текущего периода → 200, `target.type === 'group'`; чужой бюджет → 404.
- [ ] **Step 3: Запустить** — FAIL.
- [ ] **Step 4: Реализовать.**
- [ ] **Step 5: Запустить** `npm run verify`, `npm run test:e2e`, `npm run migration:drift` — всё зелёное.
- [ ] **Step 6: Commit** `feat(limits): do not carry over for a group limit (HAN-197)`.

### Task 6: PR

- [ ] PR `feat/han-197-group-report-rows → dev`, в описании `Fixes HAN-197`, замер до/после (медиана и `loops` подзапросов) из Task 2–3; HAN-197 → In Review, ссылка на PR.
