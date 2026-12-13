# HAN-131 Manual batch tails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Пакет ручных трат не дедлочится на создании магазинов, а ответ пачки показывает `deleted_at` у каждого чека.

**Architecture:** Два независимых изменения в `ManualBillBatchService`: сортировка новых имён магазинов перед `findOrCreate` и отдельный DTO чека пачки с `deleted_at`. Прогрев курсов и `last_used_at` не меняются.

**Tech Stack:** NestJS, MikroORM (PostgreSQL), Jest (`npm test` — `*.spec.ts`; `npm run test:e2e` — `*.int-spec.ts` / `*.e2e-spec.ts` на настоящей БД).

**Spec:** `docs/superpowers/specs/2026-12-13-han-131-manual-batch-tails-design.md`

## Global Constraints

- Имя магазина — первое написание в пачке (как сейчас); уникальность — по `lower(name)`.
- `deleted_at` есть только в ответе `POST /households/:hid/bills/manual-batch`; `BillListItemDto` и другие эндпоинты не меняются.
- `deleted_at`: ISO date-time строка или `null`; порядок чеков в ответе — по `client_batch_index`, как сейчас.
- Коммиты: `feat(bill)|test(bill): … (HAN-131)` + строка `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- Имена, различающиеся только регистром, в разных пачках в разном порядке (`Kiosk`/`kiosk`) — один магазин, без дедлока. Покрыто: Task 1, тест на дедлок использует разный регистр во второй пачке.
- Повтор, когда удалены все чеки пачки — ответ всё равно 200 с теми же чеками, у всех `deleted_at` заполнено. Task 2.
- Swagger: `deleted_at` описан `nullable` и `format: date-time`, иначе сгенерированный клиент фронта получит `string`. Task 2, проверка в шаге verify.
- Пачка без новых магазинов (только `market_id` или без магазина) — сортировка не ломает путь. Покрыто существующими тестами.

---

### Task 1: Сортировка новых магазинов против дедлока

**Files:**
- Modify: `src/modules/bill/manual-bill-batch.service.ts` (`write()`)
- Test: `src/modules/bill/manual-bill-batch.int-spec.ts`

**Interfaces:**
- Consumes: `MarketService.findOrCreate(em, householdId, { name })`.
- Produces: ничего нового.

- [ ] **Step 1: Write the failing test** `it('does not deadlock two batches that create the same markets in opposite order')`

Детерминированно воспроизвести крест-накрест: у сервисов каждой пачки (две отдельные `services()`) обернуть `findOrCreate` через `jest.spyOn` так, чтобы:
1. при входе увеличить общий счётчик входов и, если он стал 2, отпустить барьер;
2. вызвать оригинал;
3. только после **первого** вызова в своей пачке — дождаться барьера.

Пачка X: `market_name` `['Alpha', 'Beta']`, пачка Y: `['beta', 'alpha']` (разный регистр — см. Review Focus). Запуск `Promise.all([saveWith(x), saveWith(y)])`.

```ts
const [x, y] = await Promise.all([...]);
expect(x.created && y.created).toBe(true);
const live = await sql(
  `select lower(name) as n from markets where household_id = ? and lower(name) in ('alpha','beta') and deleted_at is null order by n`,
  [a.id],
);
expect(live).toEqual([{ n: 'alpha' }, { n: 'beta' }]);
expect(y.body.bills[0]?.market?.id).toBe(x.body.bills[1]?.market?.id);
```

Без сортировки X держит `alpha`, Y держит `beta`, затем каждая ждёт другую → PostgreSQL `40P01 deadlock detected`. С сортировкой Y на первом же вызове ждёт коммита X, барьер уже отпущен входом Y — зависания нет.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:e2e -- src/modules/bill/manual-bill-batch.int-spec.ts -t "opposite order"`
Expected: FAIL с `deadlock detected`.

- [ ] **Step 3: Implement** в `write()`: собрать `Map<lower, firstSpelling>` по строкам, затем перебирать `[...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)` и заполнять `byName` через `findOrCreate` по этому порядку. Комментарий: порядок фиксирован, чтобы параллельные пачки брали блокировки индекса `markets` в одном порядке.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run test:e2e -- src/modules/bill/manual-bill-batch.int-spec.ts`
Expected: PASS, включая `uses one market for names that differ only in case`.

- [ ] **Step 5: Commit**

```bash
git add src/modules/bill/manual-bill-batch.service.ts src/modules/bill/manual-bill-batch.int-spec.ts
git commit -m "fix(bill): manual batch creates markets in a fixed order (HAN-131)"
```

### Task 2: `deleted_at` у чеков в ответе пачки

**Files:**
- Modify: `src/modules/bill/dto/manual-batch-response.dto.ts`, `src/modules/bill/manual-bill-batch.service.ts` (`toResponse`)
- Test: `src/modules/bill/manual-bill-batch.int-spec.ts`, при необходимости `test/manual-batch.e2e-spec.ts`

**Interfaces:**
- Produces: `export class ManualBatchBillDto extends BillListItemDto { deleted_at!: string | null }` с `@ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Set when the bill was deleted after the first submit; null otherwise' })`; `ManualBatchResponseDto.bills: ManualBatchBillDto[]` (`@ApiProperty({ type: [ManualBatchBillDto] })`).

- [ ] **Step 1: Write the failing tests**

В существующем `does not bring back a deleted bill on a resend` добавить:
```ts
expect(defined(again.body.bills[0]).deleted_at).not.toBeNull();
expect(again.body.bills.slice(1).map((x) => x.deleted_at)).toEqual([null, null]);
```
Новый `it('marks every bill as live in a new batch')`: `save(batch([row(), row()]))` → `body.bills.map((x) => x.deleted_at)` равно `[null, null]`.
Новый `it('answers a resend whose bills were all deleted')`: удалить оба чека `softDeleteBill`, повтор → `created === false`, те же id, оба `deleted_at` не `null`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run test:e2e -- src/modules/bill/manual-bill-batch.int-spec.ts -t "deleted|live"`
Expected: FAIL — `deleted_at` `undefined` (и ошибка типов, пока поля нет).

- [ ] **Step 3: Implement** DTO из Interfaces и в `toResponse` возвращать `ManualBatchBillDto` с `deleted_at: bill.deleted_at?.toISOString() ?? null`. Убедиться, что `replay()` по-прежнему находит удалённые чеки (фильтра soft-delete в `em.find` нет — тест это закрепляет).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run test:e2e -- src/modules/bill/manual-bill-batch.int-spec.ts test/manual-batch.e2e-spec.ts`
Expected: PASS.

- [ ] **Step 5: Verify gate**

Run: `npm run verify`
Expected: type-check, lint, architecture, jscpd, knip, unit tests — всё зелёное. В Swagger (`api-responses.decorator.ts` использует `ManualBatchResponseDto`) у `bills[].deleted_at` — `nullable: true`, `format: date-time`.

- [ ] **Step 6: Commit**

```bash
git add src/modules/bill/dto/manual-batch-response.dto.ts src/modules/bill/manual-bill-batch.service.ts src/modules/bill/manual-bill-batch.int-spec.ts test/manual-batch.e2e-spec.ts
git commit -m "feat(bill): manual batch answer marks deleted bills (HAN-131)"
```
