# Колокольчик пакетной загрузки: статус чека после Review (HAN-177)

Короткая спека (небольшое изменение, два PR: `[S]` сервер, `[F]` фронт).
Linear: https://linear.app/hangelify/issue/HAN-177 · связана с HAN-20.

## Зачем

После пакетной загрузки строка чека в колокольчике навсегда остаётся «Draft ready»,
даже после Confirm или Discard. Пользователь не видит, какие чеки уже разобраны, а какие нет,
и не знает, что черновик, возможно, повторяет уже подтверждённый чек.

## Цели / не цели

- Цель: строка показывает судьбу чека: Viewed, Confirmed, Duplicate, Possible duplicate, Discarded.
- Цель: после своих действий (Confirm / Discard / Mark as duplicate) строка обновляется без перезагрузки.
- Не цель: живое обновление у других участников бюджета и на других устройствах (вариант B отклонён).
- Не цель: сервер сам помечает чек дубликатом. «Duplicate» в колокольчике — подсказка, решение за пользователем.
- Анти-цель: сохранённый признак дубликата, который устаревает (оригинал удалили, нажали «Keep both»).

## Подходы

- **A (выбран).** Сервер отдаёт состояние чека в элементе пакета; фронт после своих мутаций
  инвалидирует запрос пакета. Мало работы, новых событий нет.
- B. То же + SSE `bill.confirmed` / `bill.deleted` из Confirm, Delete и автоочистки. Живое
  обновление у всех, но вдвое больше серверной работы (сервисы чеков сейчас не знают о Redis,
  автоочистка удаляет пачкой через `nativeUpdate`). Отклонён: редкий сценарий.
- Отброшен: фронт запрашивает `GET /bills/:id` по каждой строке (до 20 запросов, признак
  дубликата всё равно нужен с сервера).

## Решения владельца

- «Duplicate сразу, когда готов черновик» = **возможный дубликат** (той же проверкой, что
  `possible_duplicates`), без авто-пометки.
- **Viewed — только на клиенте**, в сторе колокольчика (`sessionStorage`), сервер не трогаем.
- Подход **A**.

## Сервер `[S]`

`BillBatchItemDto` (`src/modules/bill/batch/dto/bill-batch-response.dto.ts`) — два новых поля:

- `bill_status`: `draft | confirmed | duplicate | failed | discarded | null`.
  `discarded`, если у чека `deleted_at` (неважно, кто удалил: пользователь или
  `DraftCleanupService`). `null`, пока `bill_id` нет (queued / processing).
- `possible_duplicate: boolean` — только для `bill_status = draft`; иначе `false`.
  Считается **при каждом чтении** через `BillDuplicatesService` (та же логика, что
  `possible_duplicates` в детали чека, с учётом `bill_duplicate_dismissals`), не хранится.

`getBatch` (`bill-batch.service.ts`) уже populate'ит `items.bill`; нужно, чтобы populate видел
мягко удалённые чеки (проверить глобальный фильтр `deleted_at`, если он есть) и чтобы проверка
дубликатов шла одним-двумя запросами на пакет или ≤ 20 лёгкими — *решение исполнителя*.

SSE: в `ItemEvent` (`bill-events.types.ts`) для `item.done` добавить `possible_duplicate`
и `bill_status: 'draft'`; для `item.failed` — `bill_status: 'failed'`. Новых типов событий нет.

Swagger-описания полей обновить. Тесты: unit/int на `getBatch` (draft, confirmed, duplicate,
удалённый, возможный дубликат, dismissed-пара → `false`), e2e на форму ответа
`GET bills/batches/:id`, событие `item.done` с `possible_duplicate`.

## Фронт `[F]`

- Типы: `BillBatchItem` и `ItemEventData` (`src/types/bills.ts`) получают `bill_status`
  и `possible_duplicate`; `applyBatchEvent` переносит их из события.
- Стор `billBatchStore`: у `TrackedBatch` поле `viewed: number[]` (позиции), действие
  `markViewed(batchId, position)`; сохраняется и читается из `sessionStorage` как `waiting`.
- `BatchItemRow`: клик по Review вызывает `markViewed`. Надпись — первое подходящее:
  1. `bill_status = discarded` → **Discarded**
  2. `confirmed` → **Confirmed** (зелёный, success)
  3. `duplicate` → **Duplicate** (подтверждён как дубликат)
  4. `draft` + `possible_duplicate` → **Possible duplicate** (жёлтый)
  5. `draft` + позиция во `viewed` → **Viewed**
  6. иначе — как сейчас (`queued / waiting / processing / done / failed`)
  Кнопка Review остаётся для draft-строк; для confirmed/duplicate — ссылка на чек
  (*решение исполнителя*), для discarded — без ссылки.
- Обновление: после успешных Confirm, Delete, Mark as duplicate (`useBillDetailActions`,
  группа failed на `/bills/drafts`) — `invalidateQueries` по префиксу ключа `batchKey(hid, …)`.
- Сводка в шапке пакета (`batches.summary`) не меняется.
- i18n: новые ключи `batches.chips.{viewed,confirmed,duplicate,possibleDuplicate,discarded}`.
- Тесты: `BatchBell.test.tsx` (каждый статус, приоритет, Viewed после клика по Review,
  обновление после Confirm), `billBatchStore.test.ts` (`viewed` переживает restore),
  `applyBatchEvent.test.ts`.

## Критерии готовности

- После Confirm строка зелёная «Confirmed»; после Discard — «Discarded»; без перезагрузки.
- После перехода по Review — «Viewed».
- Черновик, совпадающий с подтверждённым чеком, — «Possible duplicate» сразу после `item.done`.
- Тесты сервера и фронта выше зелёные; lint, сборка.

## Риски / открытое

- Другие участники бюджета видят новый статус только при перечитывании пакета (принято, подход A).
- Viewed пропадает при закрытии вкладки (принято: колокольчик тоже живёт в `sessionStorage`).
- Порядок деплоя: сервер первым; фронт должен терпеть отсутствие новых полей (считать
  `bill_status` неизвестным → старое поведение).
