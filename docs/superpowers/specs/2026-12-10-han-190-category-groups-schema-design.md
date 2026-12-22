# HAN-190 — Группы категорий: схема (`category_groups`, `categories.group_id`)

Linear: HAN-190 (часть 1/3 HAN-165, эпик HAN-164). Размер: небольшое изменение.

## Зачем

Первый шаг эпика «Группы категорий и лимиты на группы»: таблица групп и связь
категории с группой. API не меняется; на схеме строятся CRUD (HAN-191),
назначение категорий (HAN-192), группы по умолчанию (HAN-166) и лимит на
группу (HAN-193).

## Цели / не цели

- **Цели:** таблица `category_groups`, nullable `categories.group_id`,
  сущности MikroORM, снапшот, int-тест.
- **Не цели:** эндпоинты, валидатор имени в коде (HAN-191), засев групп по
  умолчанию (HAN-166), лимиты.
- **Анти-цели:** миграция, блокирующая запись в `categories` на проде; любое
  изменение существующих данных.

## Ограничения

- Squawk (`migrations:lint`) со всеми правилами: индекс на существующей
  таблице — только `concurrently`; FK на существующую таблицу — `NOT VALID`
  + отдельная проверка; `text` вместо `varchar(n)`, `bigint` вместо `int`.
- Применённые миграции неизменяемы; `migration:check` и снапшот согласованы.

## Подходы к индексу на `categories.group_id`

- **А (выбран владельцем):** три миграции — (1) таблица, колонка, FK
  `NOT VALID`; (2) `validate constraint`; (3) нетранзакционная
  (`isTransactional() → false`), `create index concurrently`. Squawk без
  исключений, образец для будущих индексов на живых таблицах.
- Б: одна миграция с `squawk-ignore require-concurrent-index-creation`
  (категорий ~24 на бюджет). Проще, но первое отключение правила о блокировках.

### `allOrNothing: false` (решение владельца)

MikroORM по умолчанию (`allOrNothing: true`) гонит все ожидающие миграции в
одной общей транзакции, а нетранзакционную — на другом соединении пула. Тогда
`create index concurrently` ждёт блокировку `categories`, которую держит
общая транзакция (миграция 1), а та ждёт его — накат зависает. Поэтому в
`mikro-orm.config.ts` ставим `migrations.allOrNothing: false`: каждая миграция
в своей транзакции. Цена: при падении миграции N предыдущие остаются
применёнными (все миграции обратимы). Побочно начинает реально работать
«validate в отдельной транзакции» (как задумывал
`ValidateHouseholdCopiedFromFk`).

Нетранзакционная миграция: `set lock_timeout` / `set statement_timeout`
(не `local`) перед индексом — их требует Squawk; MikroORM выполняет её
запросы через пул без закреплённого соединения, так что таймауты —
«как получится» (CLI держит одно соединение, на практике то же). Перед
`create index concurrently` — `drop index concurrently if exists`, чтобы
повтор после сбоя не оставил INVALID-индекс.

## Схема (решено)

`category_groups`:

| Колонка | Тип | Примечание |
|---|---|---|
| `id` | uuid PK `gen_random_uuid()` | |
| `household_id` | uuid not null | FK → `households` `on delete cascade` |
| `name` | text not null | `check (char_length(name) between 1 and 40)` |
| `sort_order` | bigint not null default 0 | |
| `template_key` | text null | стабильный ключ группы для приложения |
| `created_at`, `updated_at` | timestamptz not null default now() | |
| `deleted_at` | timestamptz null | мягкое удаление |

Индексы:

- `category_groups_household_id_name_lower_unique` —
  `(household_id, lower(name)) where deleted_at is null`.
- `category_groups_household_id_template_key_unique` —
  `(household_id, template_key) where template_key is not null`.
- `category_groups_household_id_index (household_id)` — **моё решение**, как
  у `categories`: оба уникальных индекса частичные, а каскадное удаление
  бюджета и выборка всех групп (включая удалённые) нуждаются в полном.

`categories.group_id uuid null` → FK `categories_group_id_fkey` →
`category_groups(id)` `on delete set null`; индекс `categories_group_id_index`
(`concurrently`).

### Смысл `template_key` (решение владельца)

Уникальный в пределах бюджета ключ, которым пользуется приложение (группы по
умолчанию HAN-166, каталог HAN-55). Пользователь меняет `name`, ключ
остаётся прежним.

**Моё решение:** уникальность `template_key` не учитывает `deleted_at`.
Повторный засев (HAN-166, `on conflict do nothing`) не воскрешает группу,
которую пользователь удалил, и не создаёт второй с тем же ключом.

## Сущности

- `CategoryGroup` (`src/entities/category-group.entity.ts`) — как `Category`:
  `@BeforeCreate/@BeforeUpdate` для меток времени, `household` ManyToOne
  с `deleteRule: 'cascade'`, индексы через `@Index({ expression })`, check
  через `@Check`.
- `Category.group?: Rel<CategoryGroup> | null` — ManyToOne,
  `deleteRule: 'set null'`. Обратную коллекцию `CategoryGroup.categories`
  добавляю, только если она нужна HAN-191 (иначе knip) — **моё решение:** не
  добавлять сейчас.
- Регистрация сущности в конфиге MikroORM; снапшот обновлён.

## Тест (int-spec)

`test/category-groups-schema.int-spec.ts`:

- имя уникально без учёта регистра среди живых групп бюджета; после мягкого
  удаления имя свободно; в другом бюджете — свободно;
- `template_key` уникален в бюджете, включая удалённые;
- check длины имени (0 и 41 символ отклоняются);
- удаление группы → `categories.group_id` становится `null`;
- удаление бюджета → группы удаляются;
- индексы и FK существуют (в стиле `db-indexes.int-spec.ts`).

## Готово, когда

`migration:up` / `migration:down` по всем трём миграциям проходят,
`migration:check` и `migration:drift` чистые, `migrations:lint` без
замечаний, `npm run verify` и int-тест зелёные.

## Оставлено исполнителю

Имена файлов/классов миграций, точный текст комментариев в миграциях.
