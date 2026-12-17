# HAN-247 Removed limit gets a new id Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Подтверждение замены, полученное до снятия лимита, отвечает 409 со свежим списком; повтор со свежими id проходит.

**Architecture:** При `kind: 'remove'` `writeLimit` после блокировки цели и до чтения версий меняет id открытой версии прямым UPDATE. Дальше всё идёт как раньше, уже с новым id: `planLimitChange`, `applyPlan` и `replaceOrRefuse` не меняются. UPDATE на месте сохраняет автора и дату создания (вставка копии перезаписала бы `created_at` в `BeforeCreate`).

**Tech Stack:** NestJS 11, MikroORM 7, PostgreSQL 16, Jest (`npm test` — `*.spec.ts`; `npm run test:e2e` — `*.int-spec.ts` / `*.e2e-spec.ts` на реальной БД).

**Spec:** `docs/superpowers/specs/2026-12-17-han-247-removed-limit-id-design.md`

## Global Constraints

- Формат запросов и ответов, схема базы и фронт не меняются. Миграций нет.
- Снятие меняет только `id`, `effective_to` и `updated_at`; `created_by_id`, `created_at`, сумма, валюта, тип и `effective_from` прежние.
- id меняется только при снятии, не при закрытии версии новой суммой, типом или заменой.
- Никаких `eslint-disable`, `@ts-ignore`, `as any`; настройки проверок не трогать.
- База для int/e2e: `docker start accounting_test_postgres accounting_test_redis` (5433 и 6380). Ниже `E2E` = `DB_PORT=5433 REDIS_PORT=6380 npm run test:e2e --`. Базу `accounting` на 5432 не трогать.
- Коммиты с `(HAN-247)` и строкой `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- Снятие и замена одновременно: проходит ровно один запрос (409 у замены или 404 у снятия) — Task 1, шаг 1.
- Из двух лимитов списка снят один: старое подтверждение не меняет ни один — Task 1, шаг 1.
- Лимит сняли не тот, кто его поставил: автор прежний — Task 1, шаг 3.
- Снятие внутри чужой транзакции с откатом: id и дата прежние — Task 1, шаг 3.
- Повторное снятие уже снятого: 404, id больше не меняется — уже закреплено тестом «update or remove without an open limit» (`category-limit.int-spec.ts`), он должен остаться зелёным.

---

### Task 1: Новый id при снятии

**Files:**
- Modify: `src/modules/category-limit/category-limit-write.ts`
- Test: `src/modules/category-limit/limit-rule.int-spec.ts`, `src/modules/category-limit/category-limit.int-spec.ts`, `src/modules/category-group/category-group-move-limit.int-spec.ts`

**Interfaces:**
- Produces: `writeLimit(…, { kind: 'remove' }, …)` возвращает версию с новым id; сигнатуры экспортируемых функций прежние.

- [ ] **Step 1: Тесты правила в `limit-rule.int-spec.ts`.**

В «a removed limit still in force» ожидать id из ответа `service.remove`, а не исходный. В `describe('confirmation')` добавить:

```ts
it('an old one does not cover a removed limit', async () => {
  const old = await limit({ category: bread }, '2026-10-01');
  const other = await limit({ category: dairy }, '2026-10-01');
  const removed = await service.remove(householdId, userId, bread, NOW);

  const conflict = await refused(() => limitGroup([old, other]));

  expect(conflict.conflicts).toMatchObject([
    { id: removed.id, effective_to: '2026-12-01' },
    { id: other, effective_to: null },
  ]);
  await limitGroup(idsOf(conflict));
  expect(await versions(bread)).toEqual([['2026-10-01', '2026-11-01']]);
  expect(await versions(dairy)).toEqual([['2026-10-01', '2026-11-01']]);
});

it('an old one does not cover a removed limit of the group', async () => {
  const old = await limit({ group: groupId }, '2026-10-01');
  await service.removeForGroup({ householdId, groupId }, userId, NOW);

  const conflict = await refused(() => limitCategory(bread, [old]));

  expect(conflict.reason).toBe('category_in_limited_group');
  expect(idsOf(conflict)).not.toContain(old);
  await limitCategory(bread, idsOf(conflict));
  expect(await versions(groupId)).toEqual([['2026-10-01', '2026-11-01']]);
});
```

В `describe('under concurrency')`, в цикле по `ROUNDS` с новыми группой и категорией, как в «two requests at once: one wins»:

```ts
it('a removal and a replacement at once: one wins', async () => {
  // в каждом круге:
  const id = await limit({ category: member }, '2026-10-01');
  const [removal, replacement] = await Promise.allSettled([
    service.remove(householdId, userId, member, NOW),
    limitGroup([id]),
  ]);
  if (removal.status === 'fulfilled') {
    expect(replacement).toMatchObject({
      status: 'rejected',
      reason: expect.any(ConflictException) as unknown,
    });
  } else {
    expect(removal.reason).toBeInstanceOf(NotFoundException);
    expect(replacement.status).toBe('fulfilled');
  }
});
```

- [ ] **Step 2: Тест переноса в `category-group-move-limit.int-spec.ts`.** Дать `refused` второй необязательный параметр `replaceLimitIds?: string[]` и передать его в `move`.

```ts
it('an old confirmation does not cover a removed limit', async () => {
  const old = await limit('category_id', bread, ['2026-10-01', null]);
  await limit('group_id', groupId, ['2026-10-01', null]);
  const removed = await limits.remove(householdId, userId, bread, NOW);

  const { conflicts } = await refused([bread], [old]);

  expect(conflicts.map((l) => l.id)).toEqual([removed.id]);
  await move([bread], [removed.id]);
  expect(await groupOf(bread)).toBe(groupId);
  expect(await versions(bread)).toEqual([['2026-10-01', '2026-11-01']]);
});
```

- [ ] **Step 3: Тесты снятия в `category-limit.int-spec.ts`.**
  - В «remove sets effective_to to next period start…» убрать `id: created.id` из `toMatchObject` и добавить `expect(removed.id).not.toBe(created.id)`.
  - В тесте отката `writeCategoryLimit joins the caller transaction…` запомнить `versionsOf(cat)` до транзакции и после отката ожидать ровно то же.
  - Добавить тест ниже. Снятие идёт от `null`, то есть не от автора; строки читать `select * from category_limits where category_id = ?`:

```ts
it('remove gives the version a new id and keeps the rest', async () => {
  // до: create(cat); before — единственная строка
  // снятие: writeCategoryLimit(tx, a, cat, { kind: 'remove' },
  //   { userId: null, today: '2026-11-15', requireOpen: true })
  expect(after).toHaveLength(1);
  expect(after[0]?.id).not.toBe(before.id);
  expect(after[0]).toEqual({
    ...before,
    id: after[0]?.id,
    effective_to: after[0]?.effective_to,
    updated_at: after[0]?.updated_at,
  });
});
```

- [ ] **Step 4: Убедиться, что тесты падают.**

Run: `E2E limit-rule category-limit.int-spec category-group-move-limit`
Expected: FAIL в новых и изменённых тестах: id прежний, замена проходит вместо 409. Тест гонки может пройти или упасть в зависимости от порядка; тест отката проходит и до правки. Остальные зелёные.

- [ ] **Step 5: Реализация в `category-limit-write.ts`.**

Неэкспортируемая функция `renewOpenId(tx: EntityManager, target: LockedTarget): Promise<void>`: `tx.nativeUpdate` по `{ ...target, effective_to: null }` ставит `id: randomUUID()`. В `writeLimit` вызвать её при `change.kind === 'remove'` после блокировки и до `loadVersions`: тогда версия сразу загружается с новым id и в identity map нет строки со старым. Открытой версии нет → UPDATE ничего не меняет, дальше прежние 404 или `unchanged`.

В комментарии функции сказать, зачем новый id: старое подтверждение замены (`replace_limit_ids`) не должно покрывать снятый лимит (HAN-247). В описание `writeLimit` добавить, что снятая версия получает новый id.

- [ ] **Step 6: Тесты проходят.**

Run: та же команда, что в шаге 4. Expected: PASS.
Run: `npm run verify`. Expected: зелёный.

- [ ] **Step 7: Коммит** `fix(category-limit): a removed limit gets a new id (HAN-247)`.

---

### Task 2: Контракт в Swagger и документации

**Files:**
- Modify: `src/modules/category-limit/decorators/api-responses.decorator.ts`
- Modify: `docs/frontend-households-integration.md`, `docs/superpowers/specs/2026-12-11-han-169-group-or-category-limit-design.md`

**Interfaces:**
- Consumes: поведение Task 1.

- [ ] **Step 1: Swagger.** Конец `REPLACING`: `A limit set, changed or removed meanwhile answers a new 409`. Ответ 200 в `ApiDeleteCategoryLimitResponses`: `Limit closed at the end of its current period; returns the closed version, which has a new id`.

- [ ] **Step 2: Документация фронта.** «If somebody set or changed a limit meanwhile» → «If somebody set, changed or removed a limit meanwhile». В строке таблицы Category limits: `(keeps the limit until the end of its current period and gives it a new id)`.

- [ ] **Step 3: Спека HAN-169, раздел «Замена».** Пункт «Любое изменение лимита создаёт версию с новым id…» заменить на: «Любое изменение лимита даёт новый id: новая сумма или тип — новую версию, снятие — новый id той же версии (HAN-247). Поэтому старое подтверждение на изменённый или снятый лимит не действует.»

- [ ] **Step 4: Полная проверка.**

Run: `npm run verify`. Expected: зелёный.
Run: `E2E` без фильтра. Expected: все наборы зелёные.
Run: `git diff --stat origin/dev -- src/migrations src/entities`. Expected: пусто.

- [ ] **Step 5: Коммит** `docs(category-limit): a removed limit gets a new id (HAN-247)`.

---

После задач: запушить ветку и открыть PR в `dev` с `Fixes HAN-247` — только с согласия владельца.
