# HAN-163 — копия бюджета помнит исходный: `copied_from`

Linear: [HAN-163](https://linear.app/hangelify/issue/HAN-163) · родитель HAN-145 · эпик HAN-21 · разблокирует фронт HAN-160.
Опирается на HAN-159 (`docs/superpowers/specs/2026-12-02-han-159-shared-budget-delete-design.md`, в dev с 083d2a5).

## Зачем

Когда owner удаляет общий бюджет с 2+ другими участниками, каждый получает копию с **новым id**.
Фронт участника помнит id активного бюджета в localStorage, после удаления не находит его и молча
берёт первый бюджет из списка. Нужна ссылка копии на исходник, чтобы фронт нашёл в `GET /households`
бюджет с `copied_from` = сохранённому id, переключил на него и объяснил, что произошло.

## Цели

- `copied_from: string | null` — id исходного бюджета — во всех ответах о бюджете.
- Копия, созданная при удалении общего бюджета, получает `copied_from` = id исходника.

## Не цели

- Имя удалившего, дата удаления и прочие сведения об исходнике: текст на фронте их не использует
  (решение владельца, 2026-12-03).
- Изменения фронта (HAN-160).
- Заполнение поля у копий, созданных до миграции.

## Подход

Рассматривали:

- (а) **колонка `households.copied_from_id`** — одна связь «копия → исходник», одна строка в insert копии, без лишних запросов в списке;
- (б) отдельная таблица связей копий — лишняя сущность для связи один-к-одному;
- (в) вычислять по членству в удалённом бюджете — ненадёжно: у пользователя может быть несколько копий, а членство в исходнике может меняться.

**Выбрано (а)**, единственный разумный вариант (одобрено владельцем).

## Дизайн

- **Миграция** `AddHouseholdCopiedFrom`: `alter table "households" add column "copied_from_id" uuid null`
  + FK `households_copied_from_id_fkey` → `households(id)` `on delete set null`, с `lock_timeout` /
  `statement_timeout` как в соседних миграциях. Колонка nullable без default — добавляется без
  переписывания таблицы. Индекс не нужен: по полю не фильтруем.
  `on delete set null` — бюджеты в проде только soft-delete, а hard-delete в cleanup-ах int-тестов
  не должен падать на ссылке копии.
- **Сущность `Household`**: `copied_from` — `ManyToOne(() => Household, { nullable: true, fieldName: 'copied_from_id', deleteRule: 'set null' })`.
- **`household-copy.ts`** (`copyHouseholdForMember`): insert копии пишет `copied_from_id = source.id`.
  Передача владения (1 другой участник) id не меняет — поле не трогаем.
- **DTO**: `HouseholdResponseDto.copied_from` —
  `@ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'The household this one was copied from when its owner deleted a shared household; null otherwise' })`.
  `HouseholdListItemDto` и `HouseholdDetailResponseDto` наследуют.
- **Сервис**:
  - `listHouseholds`: в SQL `h.copied_from_id as copied_from`;
  - `toDto`: `copied_from: h.copied_from?.id ?? null` (ссылка без populate — id уже есть).
- **Сторож колонок** HAN-159 (`COPIED_COLUMNS`) не меняется: `households` в нём нет, insert копии
  перечисляет колонки явно.
- Совместимость: поле только добавляется.

### Решения (Claude, владелец не возражал)

- Ссылка хранится навсегда, не обнуляется.
- Копия копии указывает только на ближайший исходник, цепочку не разворачиваем.
- Бэкфилла нет: связь для старых копий восстановить не из чего, HAN-159 не выпущен в релиз.

## Критерии готовности

- int (`household-copy.int-spec.ts`): у копии `copied_from_id` = id исходника.
- e2e: удаление бюджета с 2+ участниками → у каждого участника в `GET /households` его копия с
  `copied_from` = id исходника, `GET /households/:hid` копии — то же; у обычного бюджета,
  при создании (`POST /households`) и при передаче владения — `null`.
- Swagger обновлён; `npm run verify` и `npm run test:e2e` зелёные (Node 24).
