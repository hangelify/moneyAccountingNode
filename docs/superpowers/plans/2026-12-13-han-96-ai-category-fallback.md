# HAN-96 AI-разбор фото: категория без подкатегории — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** если модель не уверена в подкатегории, позиция черновика с фото получает хотя бы категорию.

**Architecture:** модель получает второй список — категории дома с UUID — и может вернуть у позиции `category_id` без `sub_category_id`. `BillPhotoService` сопоставляет id с загруженными категориями (подкатегория важнее, чужие id → `null`), `createDraftFromParsed` сохраняет `item.category` через существующий `assignLineCategory(bsc, sub, cat)`.

**Tech Stack:** NestJS, MikroORM (PostgreSQL), zod (схемы AI-задач), Jest (`npm test` — `*.spec.ts`; `npm run test:e2e` — `*.int-spec.ts` на настоящей БД).

**Spec:** `docs/superpowers/specs/2026-12-13-han-96-ai-category-fallback-design.md`

## Global Constraints

- Категории передаются модели отдельным списком со своими UUID; короткие номера (HAN-8) и JSON-изоляция (HAN-57) — не в этой задаче.
- Одно поле `category_confidence`; правило: подкатегория ≥ 0.6 → `sub_category_id`; иначе категория ≥ 0.6 → только `category_id`; иначе обе `null`. Уверенность — возвращённого уровня.
- В список входят все живые (`deleted_at: null`) категории дома, включая категории без подкатегорий. `parseOnly` — только при нуле категорий.
- Подкатегория важнее категории: при известной подкатегории категория берётся из неё, `category_id` модели игнорируется.
- id не из переданного списка (другой дом, удалённая, выдуманная) → `null`, без ошибки: AI-вызов уже оплачен.
- Ответ API не меняет форму: поля `sub_category`, `category`, `group`, `category_confidence` у позиции уже есть.
- Фронт не трогаем.

## Review Focus

1. Модель вернула известную подкатегорию и другую категорию — позиция получает категорию подкатегории (тест в Task 2).
2. В доме есть категории, но нет ни одной подкатегории — вызывается `parseAndCategorize`, а не `parseOnly`, и позиция получает категорию (тесты в Task 1 и Task 2).
3. Подкатегория модели неизвестна, а категория известна — категория сохраняется (тест в Task 2).
4. Категорию удалили между разбором и сохранением черновика (или DTO пришёл с категорией чужого дома) — черновик сохраняется, позиция без категории, не 400 (тест в Task 3).
5. Битый `category_id` в ответе модели (не uuid) — разбор не падает, поле `null` (тест в Task 1).

---

### Task 1: Контракт с моделью — список категорий, `category_id`, правило в промпте

**Files:**
- Modify: `src/modules/bill/tasks/bill-parse-categorize.task.ts`
- Modify: `src/modules/bill/tasks/schemas/parsed-and-categorized-bill.schema.ts`
- Modify: `src/modules/bill/tasks/prompts.ts`
- Modify: `src/modules/bill/bill-ai.orchestrator.ts`
- Test: `src/modules/bill/tasks/bill-parse-categorize.task.spec.ts`, `src/modules/bill/tasks/prompts.spec.ts`, `src/modules/bill/bill-ai.orchestrator.spec.ts`

**Interfaces:**
- Produces:
  - `export interface CategoryInfo { id: string; name: string }` в `bill-ai.orchestrator.ts`.
  - `BillAiOrchestrator.parseAndCategorize(image, mediaType, owner: AiCallOwner, subcategories: SubCategoryInfo[], categories: CategoryInfo[]): Promise<AiTaskResult<ParsedAndCategorizedBill>>` — передаёт `{ image, mediaType, subcategories, categories }` в задачу.
  - Вход задачи: `categories: z.array(z.object({ id: z.string().uuid(), name: z.string() }))`.
  - Позиция `ParsedAndCategorizedBill`: `category_id: string | null` (`z.uuid().nullable().catch(null)`).

- [ ] **Step 1: Написать падающие тесты**

В `bill-parse-categorize.task.spec.ts` во все существующие вызовы `buildRequest` добавить `categories: []`, и новые тесты:

```ts
it('renders the category list in the user message', async () => {
  const req = await task.buildRequest({
    image: Buffer.from('img'),
    mediaType: 'image/jpeg',
    subcategories: [],
    categories: [
      { id: '33333333-3333-3333-3333-333333333333', name: 'Dairy' },
    ],
  });
  const user = req.messages.find((m) => m.role === 'user');
  expect(user?.text).toContain('category_id | category');
  expect(user?.text).toContain('33333333-3333-3333-3333-333333333333 | Dairy');
});

it('parses an item with category_id and no sub-category', () => {
  const out = task.outputSchema.parse({ ...billWith({ sub_category_id: null, category_id: '33333333-3333-3333-3333-333333333333' }) });
  expect(out.items[0]?.category_id).toBe('33333333-3333-3333-3333-333333333333');
  expect(out.items[0]?.sub_category_id).toBeNull();
});

it('empties a malformed category_id instead of failing', () => {
  const out = task.outputSchema.parse(billWith({ category_id: 'not-a-uuid' }));
  expect(out.items[0]?.category_id).toBeNull();
});
```

`billWith(itemOverrides)` — локальный помощник теста: минимальный валидный ответ (`is_receipt: true`, одна позиция с `name`, `final_price`, `unit: 'piece'`, прочие поля `null`) с переопределёнными полями позиции.

В `prompts.spec.ts` — отдельный `describe('parse-and-categorize prompt: category fallback')`:

```ts
expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).toContain('category_id');
expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).toMatch(/Use ONLY category_id values from the provided list/);
expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).toMatch(/0\.6/);
```

В `bill-ai.orchestrator.spec.ts` — проверка, что `parseAndCategorize(..., subs, cats)` вызывает `gateway.run` с `{ image, mediaType, subcategories: subs, categories: cats }`.

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `npm test -- src/modules/bill/tasks src/modules/bill/bill-ai.orchestrator.spec.ts`
Expected: FAIL (нет `categories` во входе, нет `category_id` в схеме и промпте).

- [ ] **Step 3: Реализовать**

- Схема: `category_id: z.uuid().nullable().catch(null)` рядом с `sub_category_id`; комментарий над схемой уже покрывает «unknown ids are dropped by the caller».
- Задача: во вход `categories`; user-сообщение — сначала `Available categories (category_id | category):\n<id> | <name>` построчно, затем прежнее дерево подкатегорий, затем `Extract the bill data and categorize each item.`
- Промпт `BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT`: «a list of the user's spending categories and sub-categories»; у позиции описать `sub_category_id` (UUID из списка подкатегорий при уверенности ≥ 0.6, иначе null), `category_id` (если подкатегория не подходит уверенно, но категория подходит с уверенностью ≥ 0.6 — UUID из списка категорий; иначе null), `category_confidence` — уверенность возвращённого уровня. В Rules добавить `Use ONLY category_id values from the provided list.`
- Оркестратор: `CategoryInfo` и пятый параметр.

- [ ] **Step 4: Тесты проходят**

Run: `npm test -- src/modules/bill/tasks src/modules/bill/bill-ai.orchestrator.spec.ts`
Expected: PASS. `npm run type-check` пока падает в `bill-photo.service.ts` (нет пятого аргумента), а pre-commit hook запускает type-check, поэтому у Task 1 нет своего коммита: Task 1 и Task 2 коммитятся вместе в конце Task 2.

---

### Task 2: `BillPhotoService` — категории в запрос и сопоставление ответа

**Files:**
- Modify: `src/modules/bill/bill-photo.service.ts`
- Test: `src/modules/bill/bill-photo.service.spec.ts`, `src/modules/bill/bill-draft-from-ai.int-spec.ts` (только конструктор)

**Interfaces:**
- Consumes: `BillAiOrchestrator.parseAndCategorize(..., subcategories, categories: CategoryInfo[])` из Task 1; позиция с `category_id`.
- Produces: конструктор `BillPhotoService(orchestrator, subCategoryRepo: EntityRepository<SubCategory>, categoryRepo: EntityRepository<Category>)` (`@InjectRepository(Category)`, `Category` уже в `forFeature` модуля). Позиция ответа «только категория»: `sub_category: null`, `category: { id, name }`, `group: toLineGroupRef({ category })`.

- [ ] **Step 1: Написать падающие тесты** (`bill-photo.service.spec.ts`)

Во все `new BillPhotoService(...)` добавить третий аргумент `makeCatRepo(cats)` (`find` → `cats`). По умолчанию `cats` = категории из `makeSubs()` (`cat-a` Bread, `cat-b` Dairy) плюс `{ id: 'cat-c', name: 'Snacks', group: null }` без подкатегорий. Новые тесты:

1. `sends categories, including ones without sub-categories, to the model` — `parseAndCategorize` вызван с пятым аргументом `[{id:'cat-a',name:'Bread'},{id:'cat-b',name:'Dairy'},{id:'cat-c',name:'Snacks'}]`.
2. `keeps the category when the sub-category is unclear` — позиция `{ sub_category_id: null, category_id: 'cat-c', category_confidence: 0.7 }` → `sub_category: null`, `category: { id: 'cat-c', name: 'Snacks' }`, `category_confidence: 0.7`, `group: null`.
3. `takes the category of a known sub-category over the model's category_id` — `{ sub_category_id: 'sub-a', category_id: 'cat-b' }` → `category: { id: 'cat-a', name: 'Bread' }`.
4. `falls back to the category when the sub-category id is unknown` — `{ sub_category_id: 'sub-x', category_id: 'cat-b' }` → `sub_category: null`, `category.id === 'cat-b'`.
5. `drops a category id not in the household list` — `{ sub_category_id: null, category_id: 'cat-foreign' }` → `category: null`, `group: null`.
6. `categorizes when the household has categories but no sub-categories` — sub-репо `[]`, cat-репо `[cat-c]` → вызван `parseAndCategorize` (не `parseOnly`), позиция с `category_id: 'cat-c'` → `category.id === 'cat-c'`.
7. `parses only when the household has no categories` — оба репо `[]` → вызван `parseOnly`.
8. `answers the group of a category-only line` — категория с `group: { id: 'grp-a', name: 'Food', deleted_at: undefined }` → `group: { id: 'grp-a', name: 'Food', manual: false }`.

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `npm test -- src/modules/bill/bill-photo.service.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Реализовать**

- Категории: `categoryRepo.find({ household: { id: householdId }, deleted_at: null }, { populate: ['group'], orderBy: { name: 'asc' } })`.
- Подкатегории — как сейчас. `parseOnly`, если категорий 0.
- `fromParsedAndCategorized(bill, subsById, catsById)`: `sub = subsById.get(sub_category_id)`; `category = sub?.category ?? catsById.get(category_id)`; `sub_category` — как сейчас; `category: category ? { id, name } : null`; `group: toLineGroupRef({ category })`.
- В `bill-draft-from-ai.int-spec.ts` у существующего `new BillPhotoService(orchestrator, subRepo)` добавить cat-репо с `find` → `[]` и в мок-ответе ничего не менять.

- [ ] **Step 4: Тесты и типы**

Run: `npm test -- src/modules/bill && npm run type-check`
Expected: PASS, без ошибок типов.

- [ ] **Step 5: Коммит (Task 1 + Task 2)**

```bash
git add src/modules/bill/tasks src/modules/bill/bill-ai.orchestrator.ts src/modules/bill/bill-ai.orchestrator.spec.ts src/modules/bill/bill-photo.service.ts src/modules/bill/bill-photo.service.spec.ts src/modules/bill/bill-draft-from-ai.int-spec.ts
git commit -m "feat(bill): AI photo parse falls back to a category (HAN-96)"
```

---

### Task 3: Черновик сохраняет категорию позиции без подкатегории

**Files:**
- Modify: `src/modules/bill/bill-crud.service.ts` (`createDraftFromParsed`, новый `findDraftCategories` рядом с `findDraftSubCategories`)
- Modify: `src/modules/bill/dto/parsed-bill-response.dto.ts` (описание поля `category`)
- Test: `src/modules/bill/bill-draft-from-ai.int-spec.ts`

**Interfaces:**
- Consumes: позиция `ParsedBillItemResponseDto` с `category: { id, name } | null` (Task 2).
- Produces: `private async findDraftCategories(householdId: string, items: ParsedBillItemResponseDto[]): Promise<Map<string, Category>>` — живые категории дома по `item.category.id` для позиций **без** `sub_category`; неизвестные id молча отсутствуют в карте (без 400).

- [ ] **Step 1: Написать падающие int-тесты** (`bill-draft-from-ai.int-spec.ts`)

1. `keeps the category of a line the model could only categorize` — полный путь: мок-оркестратор отдаёт `ParsedAndCategorizedBillSchema.parse(...)` с позицией `{ sub_category_id: null, category_id: categoryId, category_confidence: 0.7 }`; cat-репо → `[{ id: categoryId, name: 'Food', group: null }]`; после `createDraftFromParsed`:
   ```ts
   expect(defined(items[0]).sub_category).toBeNull();
   expect(defined(items[0]).category?.id).toBe(categoryId);
   expect(Number(items[0]?.category_confidence)).toBe(0.7);
   ```
2. `saves a line without a category when its category is gone or foreign` — `parsedDto` с позицией `{ sub_category: null, category: { id: randomUUID(), name: 'X' } }` → черновик сохранён, `items[0].category` `null`.
3. `takes the sub-category's category over the line's category` — `parsedDto` с `sub_category: { id: subCategoryId, ... }` и `category: { id: <id другой категории этого дома>, ... }` → `items[0].category.id === categoryId`.

Для теста 3 в `beforeAll` создать вторую категорию дома `Other` (и удалять её в `afterAll` — уже покрыто `DELETE FROM categories WHERE household_id`).

- [ ] **Step 2: Убедиться, что тесты падают**

Run: `npm run test:e2e -- src/modules/bill/bill-draft-from-ai.int-spec.ts`
Expected: FAIL на тесте 1 (`category` позиции `null`). Нужен локальный PostgreSQL (`DB_*` как в CI).

- [ ] **Step 3: Реализовать**

- `findDraftCategories`: `this.em.find(Category, { id: { $in }, household: { id: householdId }, deleted_at: null })`, только для позиций без `sub_category`; пустой набор → пустая карта без запроса.
- В цикле `createDraftFromParsed`: `assignLineCategory(bsc, subCatOrNull, (item.category && cats.get(item.category.id)) || null)`. Если подкатегория найдена, `assignLineCategory` сам берёт её категорию.
- DTO: у `category` описание `"The line's category, set with or without a sub-category; null when the line has none. When saving a draft it is used only for a line without a sub-category"`. У `group` описание не менять.

- [ ] **Step 4: Тесты проходят**

Run: `npm run test:e2e -- src/modules/bill/bill-draft-from-ai.int-spec.ts && npm test -- src/modules/bill`
Expected: PASS.

- [ ] **Step 5: Полная проверка**

Run: `npm run verify`
Expected: type-check, lint, arch, dup, knip и unit-тесты зелёные.

- [ ] **Step 6: Коммит**

```bash
git add src/modules/bill/bill-crud.service.ts src/modules/bill/dto/parsed-bill-response.dto.ts src/modules/bill/bill-draft-from-ai.int-spec.ts
git commit -m "feat(bill): photo draft keeps a category-only line (HAN-96)"
```
