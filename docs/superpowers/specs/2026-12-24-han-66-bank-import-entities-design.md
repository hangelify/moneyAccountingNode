# HAN-66 — Сущности bank_imports и bank_transactions

Linear: HAN-66 (родитель HAN-38, эпик HAN-37). Размер: небольшое изменение.
Блокирует: HAN-67 (отпечаток), HAN-68 (жизненный цикл), HAN-277 (копирование импортов).

## Зачем

Хранилище импортов и банковских операций, на котором строятся остальные шаги эпика:
траты из выписки попадают в бюджет и не задваиваются. Здесь только схема.

## Цели / не цели

- **Цели:** две таблицы, сущности MikroORM, миграция up/down, снапшот; база сама
  не пропускает противоречивые строки.
- **Не цели:** сервисы, эндпоинты, разбор файла, расчёт отпечатка; уникальность по
  `file_sha256` (HAN-68), `bank_tx_id` / `fingerprint` и ссылка на прошлую операцию
  (HAN-67); шаблоны (HAN-72); копирование (HAN-277); очистка (HAN-71).
- **Анти-цели:** полный номер счёта или IBAN в отдельной колонке; исходный файл в базе или S3.

## Решения владельца (2026-12-24)

1. Формат — `bank` + `format`; `template_id` не заводим.
2. Статусы импорта рассчитаны на фоновую обработку; у `failed` есть код ошибки.
3. `amount` — списано со счёта, со знаком; `original_*` — сумма в валюте покупки.
   Дополнительно `fee` и `balance_after`.
4. Статус операции `created` — чек создан из строки; `linked` — привязана к существующему.
5. Копирование импортов при удалении общего бюджета — HAN-277, до HAN-81.
6. Целостность — вариант Б (ниже).

## Подходы

- **А.** Простые внешние ключи, правила в сервисах. Меньше кода, но операция может
  оказаться не в том бюджете, что её импорт, и база это пропустит.
- **Б (выбран).** Составной ключ `(import_id, household_id)` и `CHECK`. Цена —
  дополнительный уникальный индекс и вторая связь в сущности.

## Схема

### bank_imports

| Колонка | Тип | Null | Примечание |
|---|---|---|---|
| `id` | uuid | нет | |
| `household_id` | uuid | нет | → households, on delete cascade |
| `bank` | enum `bank_code` | нет | `maib` |
| `format` | enum `bank_statement_format` | нет | `pdf` |
| `file_sha256` | text | нет | |
| `status` | enum `bank_import_status` | нет | `processing` (по умолчанию), `pending`, `confirmed`, `cancelled`, `failed` |
| `error_code` | enum `bank_import_error` | да | `unsupported_file`, `parse_failed`, `internal_error` |
| `created_by_user_id` | uuid | да | → users, on delete set null |
| `created_at` | timestamptz | нет | now() |
| `confirmed_at` | timestamptz | да | |

- Unique `(id, household_id)` — цель составного ключа.
- Индексы `(household_id, created_at desc)` и `(created_by_user_id)`.
- Check: `char_length(file_sha256) = 64`; `(status = 'failed') = (error_code is not null)`;
  `(status = 'confirmed') = (confirmed_at is not null)`.

Счётчики не хранятся, а считаются по строкам: после удаления чека статус строки
меняется, и сохранённый счётчик разошёлся бы с ней.

### bank_transactions

| Колонка | Тип | Null | Примечание |
|---|---|---|---|
| `id` | uuid | нет | |
| `import_id`, `household_id` | uuid | нет | вместе → bank_imports `(id, household_id)`, on delete cascade; `household_id` также → households, cascade |
| `row_index` | bigint | нет | порядок в файле, с 0 |
| `account_mask` | text | да | последние 4 знака |
| `operation_date` | date | нет | |
| `booking_date` | date | да | |
| `amount`, `currency` | numeric(19,2), `currency_enum` | нет | списано (−) или зачислено (+) по счёту |
| `original_amount`, `original_currency` | те же | да | со знаком, в валюте операции |
| `fee` | numeric(19,2) | да | у maib уже входит в `amount` |
| `balance_after` | numeric(19,2) | да | может быть отрицательным |
| `raw_merchant` | text | нет | |
| `raw_description` | text | да | обнуляет HAN-71 |
| `bank_tx_id` | text | да | |
| `fingerprint` | text | нет | |
| `type` | enum `bank_transaction_type` | нет | `expense`, `income`, `transfer`, `cash_withdrawal`, `refund` |
| `status` | enum `bank_transaction_status` | нет | `new` (по умолчанию), `created`, `linked`, `already_imported`, `skipped`, `skipped_by_user` |
| `bill_id` | uuid | да | → bills, on delete set null |

- Unique `(import_id, row_index)`; он же индекс для выборки строк импорта.
- Индексы `(household_id, operation_date)` и `(bill_id)` where `bill_id is not null`.
- Check: `original_amount` и `original_currency` обе заполнены или обе пустые;
  `amount <> 0`; `fee >= 0`; `row_index >= 0`; `char_length(account_mask) <= 4`;
  `char_length(fingerprint) = 64`; ни одна из четырёх сумм не `NaN` (`numeric` его
  принимает, и он проходит `<> 0` и `>= 0`).

`text` с проверкой длины и `bigint` вместо `varchar(n)` и `int` требует Squawk (как в `category_groups`).

Правила «`created` / `linked` ⇒ есть `bill_id`» в базе нет: физическое удаление чека
обнуляет ссылку, и такая проверка сломала бы удаление. Это правило держат сервисы.

## Составной ключ в MikroORM

Проверено на временной базе (MikroORM 7, PostgreSQL 16). Одна связь с двумя колонками
создаёт правильный ключ, но портит запросы: `{ import: id }` падает, а
`{ import: entity }` молча возвращает пустой список. Поэтому связей две:

- `import` — обычная, по `import_id`, `createForeignKeyConstraint: false`; для кода;
- `import_scope` — только описание ключа: `joinColumns: ['import_id', 'household_id']`,
  `referencedColumnNames: ['id', 'household_id']`, `ownColumns: []`,
  `columnTypes: ['uuid', 'uuid']`, `nullable`, `hidden`. Код её не читает и не присваивает
  (присваивание меняет `import_id`), в сущности — комментарий почему.

С такой парой работают фильтры по id, сущности и `$in`, populate, коллекция, вставка и
обновление; дрейф пустой; строка с чужим `household_id` отклоняется.
Проверка шла через EntitySchema; на декораторах её повторяют int-тесты.

## Поведение

- Бюджеты и чеки удаляются мягко, поэтому каскад и обнуление `bill_id` срабатывают
  только при физическом удалении. Сырые описания мягко удалённого бюджета чистит HAN-71.
- При переносе чека в другой бюджет операция остаётся там, куда загрузили выписку:
  `bill_id` намеренно не привязан к `household_id`.
- Таблицы не увеличивают ревизию бюджета (HAN-269), как и `bill_batches`: превью не
  меняет данные бюджета, а созданный чек увеличит её сам.

## Миграция и тесты

- Одна миграция с таймаутами по README; таблицы новые, поэтому индексы без
  `concurrently`. `down` удаляет таблицы, затем новые enum'ы.
- int-тест (`test/bank-import-schema.int-spec.ts`): запись и чтение через сущности,
  запросы по `import`; операция с чужим бюджетом отклонена; каждый check и unique;
  удаление импорта и бюджета удаляет строки, удаление чека обнуляет `bill_id`; down/up.

## Критерии готовности

- `npm run verify`, `npm run test:e2e`, `migration:check`, `migration:drift` и
  `migrations:lint` чистые.
- Физическое удаление household каскадно удаляет импорты и операции.

## Для следующих задач

- HAN-67: строки `already_imported` хранятся рядом с оригиналом, поэтому уникальные
  индексы из описания HAN-67 должны их исключать.
- HAN-71: имя человека бывает и в `raw_merchant` (ИП, переводы), не только в
  `raw_description`; очищать нужно с учётом этого.

## Оставлено исполнителю

Имена ограничений и файлов enum'ов, порядок полей, структура тестов.
