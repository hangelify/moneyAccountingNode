# HAN-201 Группа у позиции чека: API позиции и ответы — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** позицию чека можно положить в ручную группу, сбросить её к группе категории и создать позицию «только группа»; ответы показывают группу позиции.

**Architecture:** чтение — `group` позиции считается из `bsc.group ?? bsc.category.group` (общий хелпер в `bill-lines.ts`), для этого во всех загрузках позиций догружаются `group` и `category.group`. Запись — новый модуль `line-groups.ts`: внутри транзакции записи один запрос живых групп бюджета `FOR SHARE` и применение `group_id` к позиции по правилу «нет поля / null / uuid».

**Tech Stack:** NestJS, MikroORM (PostgreSQL), class-validator, Jest (`npm run test:e2e` гоняет `*.e2e-spec.ts` и `*.int-spec.ts` на настоящей БД).

**Spec:** `docs/superpowers/specs/2026-12-12-han-201-line-group-api-design.md`

## Global Constraints

- `bill_sub_categories.group_id` — только ручная группа; `null` — группа категории. Группа позиции = ручная, иначе группа категории, иначе `null`.
- Ответ: `group: { id, name, manual } | null`, `manual = group_id is not null`.
- `group_id` у позиции с `id`: поля нет — без изменений; `null` — сброс; uuid — ручная группа. У новой позиции: нет поля или `null` — без ручной группы.
- Ручная группа, равная группе категории, хранится как ручная. Смена категории ручную группу не трогает.
- Чужая или удалённая группа — 400. Проверка — один запрос `FOR SHARE` внутри транзакции записи, после блокировки чека и до записи позиций.
- Ответ переноса чека не меняется. `manual-batch` (HAN-175) не трогаем.
- Старые запросы без `group_id` работают как раньше.

## Review Focus

1. Старый фронт правит чек с ручной группой через `items` без `group_id` — группа должна остаться (тест в Task 2).
2. Группу удаляют, пока запись чека ждёт или идёт, — позиция не должна остаться со ссылкой на удалённую группу (тест в Task 2: блокировка `FOR SHARE` против удаления).
3. Новая позиция «только группа» в confirm/update без `raw_name` — имя берётся из группы, а не падает на `category!.name` (тест в Task 2).
4. Одна и та же группа на нескольких позициях — один запрос, без ложного 400 из-за повторяющихся id (тест в Task 2).
5. У категории позиции удалена группа — в ответе `group: null`, не удалённая группа (тест в Task 1).

---

### Task 1: Группа позиции в ответах

**Files:**
- Modify: `src/modules/bill/dto/parsed-bill-response.dto.ts` — `LineGroupRefDto`, поле `group` у `ParsedBillItemResponseDto`
- Modify: `src/modules/bill/dto/bill-detail-response.dto.ts` — поле `group` у `BillItemResponseDto`
- Modify: `src/modules/bill/bill-lines.ts` — `toLineGroupRef`
- Modify: `src/modules/bill/bill-crud.service.ts` — populate (`getBill` ~391, черновик по фото ~641, список черновиков ~726, `updateBill` ~455), сборка позиций (~659, ~1129)
- Modify: `src/modules/bill/bill-photo.service.ts` — populate `category.group` у подкатегорий (~41), `group` в `fromParsedAndCategorized` и `null` в ответе без AI-категорий
- Test: `test/bill-line-group-responses.e2e-spec.ts`

**Interfaces:**
- Produces:
  - `class LineGroupRefDto { id: string; name: string; manual: boolean }` (Swagger: `manual` — «true: группа выбрана для позиции вручную; false: группа категории»).
  - `toLineGroupRef(line: { group?: CategoryGroup | null; category?: Category | null }): LineGroupRefDto | null` — `line.group` (manual `true`), иначе `toCategoryGroupRef(line.category?.group)` (manual `false`); удалённая группа категории → `null` (это уже делает `toCategoryGroupRef`). Требует загруженных `group` и `category.group`.
  - Константа populate для позиций, например `LINE_REFS = ['sub_category.category', 'category.group', 'group'] as const` в `bill-lines.ts`, чтобы четыре места не расходились.

- [ ] **Step 1: Написать падающий e2e-тест** `test/bill-line-group-responses.e2e-spec.ts`. Данные: группа «Food» с категорией «Dairy» (+ подкатегория), группа «Pets»; ручная группа ставится прямым SQL `update bill_sub_categories set group_id = ?` (API записи появится в Task 2). Кейсы:
  - `it('detail shows the category group with manual false')` — `GET /bills/:id` → `items[0].group` равно `{ id: food, name: 'Food', manual: false }`.
  - `it('detail shows a manual group with manual true')` — после SQL → `{ id: pets, name: 'Pets', manual: true }`.
  - `it('a line without category and group answers group null')`.
  - `it('a deleted category group answers null')` — `DELETE /category-groups/:food` → `group: null`.
  - `it('drafts list shows the category group')` — черновик через `createDraftFromParsed` (как в `bill-line-category-writes.e2e-spec.ts`), `GET /bills/drafts` → `group.manual === false`.
  - `it('photo parse preview shows the category group')` — по образцу существующего e2e разбора фото с подменой оркестратора (`test/parse-photo-*.e2e-spec.ts`); у позиции с подкатегорией из Dairy `group: { id: food, name: 'Food', manual: false }`.
- [ ] **Step 2: Запустить** `npm run test:e2e -- test/bill-line-group-responses.e2e-spec.ts` — FAIL: `group` нет в ответе.
- [ ] **Step 3: Реализовать** `LineGroupRefDto`, `toLineGroupRef`, `LINE_REFS`, поле `group` в обоих DTO (`@ApiProperty({ type: LineGroupRefDto, nullable: true })`), populate во всех местах из списка файлов (`billSubCategories.` + `LINE_REFS`), `group: toLineGroupRef(bsc)` в сборке позиций. В `bill-photo.service.ts` — `group: sub?.category.group ? { ...toCategoryGroupRef(sub.category.group)!, manual: false } : null` (удалённая — `null`) и `group: null` в ветке без подкатегорий.
- [ ] **Step 4: Запустить** тот же тест — PASS; затем `npm run test:e2e -- test/bill-line-category` и `npm run test:e2e -- parse-photo` — PASS (старые ответы не сломаны).
- [ ] **Step 5: Коммит** `feat(bill): a bill line answers its group (HAN-201)`.

### Task 2: `group_id` в create / confirm / update через `items`

**Files:**
- Create: `src/modules/bill/line-groups.ts`
- Modify: `src/modules/bill/dto/create-bill.dto.ts` — `group_id`, валидатор «подкатегория, категория или группа»
- Modify: `src/modules/bill/dto/confirm-bill.dto.ts` — условие `raw_name` учитывает группу
- Modify: `src/modules/bill/bill-crud.service.ts` — `createBill` (~216), `confirmDraft` (~752), `updateBill` (~447), `applyItems` (~1017), `toBillItems` (~1078)
- Test: `test/bill-line-group-writes.e2e-spec.ts`, `src/modules/bill/line-groups.int-spec.ts`

**Interfaces:**
- Consumes: `toLineGroupRef`, `LINE_REFS` из Task 1.
- Produces (в `line-groups.ts`):
  - `lockLineGroups(em: EntityManager, householdId: string, items: { group_id?: string | null }[]): Promise<Map<string, CategoryGroup>>` — уникальные uuid из `items`; пусто → пустая карта без запроса; один `em.find(CategoryGroup, { id: { $in }, household: householdId, deleted_at: null }, { lockMode: LockMode.PESSIMISTIC_READ })` (`FOR SHARE`); любой id не найден → `BadRequestException(\`Category group with ID ${id} not found\`)`.
  - `applyLineGroup(line: BillSubCategory, groupId: string | null | undefined, groups: Map<string, CategoryGroup>): void` — `undefined` → ничего; `null` → `line.group = null`; uuid → `line.group = groups.get(id)!`.
- DTO: `CreateBillItemDto.group_id?: string | null` (`@IsOptional() @IsUUID()`, Swagger: «Manual group of the line; null or omitted on a new line — the category's group. On a line with id: omitted keeps its manual group, null resets it to the category's group»). `ConfirmBillItemDto` наследует его через `OmitType`.

- [ ] **Step 1: Написать падающие тесты.**
  `test/bill-line-group-writes.e2e-spec.ts` (данные как в Task 1, плюс второй пользователь со своей группой для «чужой»):
  - `it('create stores a manual group')` — `POST /bills` с `items[0].group_id = pets` → ответ `group.manual === true`, в БД `group_id = pets`.
  - `it('create accepts a group-only line named after the group')` — позиция только с `group_id` → 201, `raw_name === 'Pets'`, `category === null`.
  - `it('create rejects a line with neither sub-category, category nor group')` → 400 (как сейчас); `group_id: null` без категории — тоже 400.
  - `it('update with items keeps the manual group when group_id is omitted')` — позиция с ручной группой, `PUT` с `items: [{ id, category_id, amount, product_count }]` → `group.manual === true`, та же группа.
  - `it('update with group_id null resets to the category group')` → `{ id: food, manual: false }`, в БД `group_id is null`.
  - `it('a manual group equal to the category group stays manual')` — `group_id = food` у позиции из Dairy → `manual: true`; затем категорию Dairy переложить в Pets (`PUT /category-groups/:pets/categories`) → позиция остаётся в Food.
  - `it('changing the category keeps the manual group')`.
  - `it('confirm stores a manual group and names a new group-only line after the group')`.
  - `it('the same group on several lines is accepted')` — три позиции с одним `group_id` → 201.
  - `it('a group of another household is rejected')` → 400; `it('a deleted group is rejected')` → 400; чек не изменён (повторный `GET` совпадает).
  - `it('old requests without group_id answer as before')` — create/confirm/update без поля → 2xx, `group.manual === false`.
  `src/modules/bill/line-groups.int-spec.ts`:
  - `it('a group delete waits for a bill write and clears its new line')` — транзакция A через `em.fork().transactional`: `lockLineGroups` + запись позиции с `group_id`, держит транзакцию открытой (promise-защёлка); параллельно `CategoryGroupService.remove(group)` не завершается, пока A открыта; после commit A — `remove` завершается, у позиции `group_id is null`.
  - `it('a bill write after the delete gets 400')` — после `remove` `lockLineGroups` бросает `BadRequestException`.
- [ ] **Step 2: Запустить** `npm run test:e2e -- bill-line-group-writes line-groups` — FAIL (`group_id` отклоняется как лишнее поле / функций нет).
- [ ] **Step 3: Реализовать DTO.** В `CreateBillItemDto` условие обязательности `sub_category_id` — `o.sub_category_id != null || (o.category_id == null && o.group_id == null)`, сообщение `'Send sub_category_id, category_id, group_id or a combination'`. В `ConfirmBillItemDto.raw_name` условие — `!o.id && !o.sub_category_id && !o.category_id && !o.group_id`, описание добавить «else the group name».
- [ ] **Step 4: Реализовать `line-groups.ts`** по Interfaces.
- [ ] **Step 5: Подключить в сервисе.**
  - `createBill`: `toBillItems` вызывается внутри `em.transactional`, после `lockLineGroups(em, householdId, dto.items)`; `toBillItems(bill, items, found, groups)` вызывает `applyLineGroup` и ставит `raw_name = subCat?.name ?? category?.name ?? bsc.group!.name`.
  - `confirmDraft` и `updateBill` (ветка `items`): `lockLineGroups` сразу после блокировки чека; `applyItems(em, bill, items, found, groups)` вызывает `applyLineGroup` после `assignLineCategory`; `raw_name = item.raw_name ?? bsc.raw_name ?? subCat?.name ?? category?.name ?? bsc.group!.name`.
  - populate позиций перед ответом — `LINE_REFS`.
- [ ] **Step 6: Запустить** тесты Step 2 — PASS; затем `npm run test:e2e -- bill-confirm bill-update bill-line-category manual-bill-edit` — PASS.
- [ ] **Step 7: Коммит** `feat(bill): bill lines take a manual group on create, confirm and update (HAN-201)`.

### Task 3: `group_id` в короткой правке одной позиции

**Files:**
- Modify: `src/modules/bill/dto/update-bill.dto.ts` — `group_id` как поле короткой правки
- Modify: `src/modules/bill/manual-bill-edit.ts` — `hasLineShortcut`, `applyLineShortcut`, тексты ошибок
- Modify: `src/modules/bill/bill-crud.service.ts` — `editLines` (~495) берёт группы
- Test: `test/bill-line-group-writes.e2e-spec.ts` (новый `describe('line shortcut')`)

**Interfaces:**
- Consumes: `lockLineGroups`, `applyLineGroup` из Task 2.
- Produces: `UpdateBillDto.group_id?: string | null` (`@ValidateIf(o => o.group_id !== null) @IsUUID() @IsOptional()`, описание `${LINE_SHORTCUT} Manual group of the line; null resets it to the category's group.`); `hasLineShortcut` учитывает `dto.group_id !== undefined`; `applyLineShortcut(line, dto, found, groups: Map<string, CategoryGroup>)`.

- [ ] **Step 1: Написать падающие тесты:**
  - `it('shortcut sets a manual group on a one-line manual bill')` — `PUT { group_id: pets }` → `group: { id: pets, manual: true }`.
  - `it('shortcut group_id null resets the group')`.
  - `it('shortcut group_id with items is rejected')` → 400, сообщение содержит `group_id`.
  - `it('shortcut group_id on a bill with two lines is rejected')` → 400.
  - `it('shortcut with a foreign group is rejected')` → 400.
- [ ] **Step 2: Запустить** `npm run test:e2e -- bill-line-group-writes` — новые FAIL.
- [ ] **Step 3: Реализовать.** Тексты ошибок в `checkUpdate`/`checkLineShortcut`: «category_id, sub_category_id, group_id and note …». В `editLines` при `hasLineShortcut(dto)` — `lockLineGroups(em, householdId, [dto])` до `checkLineShortcut`; `applyLineShortcut` вызывает `applyLineGroup(line, dto.group_id, groups)`; смена группы не сбрасывает `category_confidence`.
- [ ] **Step 4: Запустить** `npm run test:e2e -- bill-line-group-writes manual-bill-edit bill-update` — PASS.
- [ ] **Step 5: Полная проверка** `npm run verify` и `npm run test:e2e` — всё зелёное.
- [ ] **Step 6: Коммит** `feat(bill): the one-line shortcut takes a manual group (HAN-201)`.
