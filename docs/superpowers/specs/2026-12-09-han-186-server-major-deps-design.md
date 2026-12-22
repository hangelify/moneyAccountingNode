# HAN-186 — мажорные обновления зависимостей сервера

Linear: [HAN-186](https://linear.app/hangelify/issue/HAN-186) · родитель HAN-184 (аудит npm) ·
подзадачи HAN-211, HAN-212, HAN-213, HAN-214 · связано с HAN-15 (Dependabot), HAN-12 (контрактные тесты).
Опирается на HAN-185 (`npm audit fix`, в dev с 268a3a9).

## Зачем

25 пакетов сервера отстают на мажор (срез `npm outdated` 2026-12-09). Чем дольше ждать, тем больнее
обновляться пачкой; часть security-фиксов (`glob`/`minimatch` через `@nestjs/cli`) приходит только с мажором.

## Цели

- Все `@nestjs/*` на 12, AI SDK (`@anthropic-ai/sdk` 1.x, `openai` 7), `helmet` 9, `ioredis` 6,
  `file-type` 22, `dotenv` 18, `class-validator` 0.15, `@types/supertest` 7, `@types/node` 24.
- TypeScript 5.9 → последняя 6.x.
- Миноры/патчи — до `wanted`.
- `npm outdated` без отставаний на мажор, кроме осознанно отложенных (ниже).

## Не цели

- **TypeScript 7** — отложен (решение владельца, 2026-12-09). У TS 7.0 нет программного API (обещан в 7.1);
  без него не работают `ts-jest`, `ts-node`, `typescript-eslint`, `nest build`. Вернуться после TS 7.1
  и поддержки в ts-jest/typescript-eslint.
- **Node 26** — остаёмся на Node 24 (Docker, `.nvmrc`, `engines`); переход — в HAN-15.
- MikroORM: `latest` = 6.x — это тег npm, не отставание; 7.x не трогаем.
- Docker-образы (Postgres, Redis, mailpit), GitHub Actions — HAN-15.
- Ручной смоук и живые вызовы AI-провайдеров — отдельная задача HAN-225 (решение владельца, 2026-12-09).

## Подход

Рассматривали:

- (а) **по одному PR на группу, последовательно от свежего `dev`** — регрессию легко привязать к пакету, PR-ы
  не конфликтуют по `package-lock.json`;
- (б) один PR на всё — проще в работе, но поломку не локализовать, огромный diff lockfile.

Выбран (а) (владелец, 2026-12-09; разбиение — в Linear). Следующий PR начинается после мёржа предыдущего.

## PR-ы

| # | Задача / ветка | Состав | На что смотреть |
|---|---|---|---|
| 1 | HAN-211 `chore/han-211-nestjs-12` | `@nestjs/common, core, platform-express, testing, swagger, jwt, passport, cli, schematics` → 12, `schedule` 6 → 12; `typescript` → 6.x (требование NestJS 12); `class-validator` 0.15 | migration guide v11→12; ESM-пакеты при CommonJS-приложении; порядок lifecycle-хуков (Redis, BullMQ, `bill-events.hub`); cron (`draft-cleanup`, `bill-batch.sweeper`, `retention`); guard'ы, Swagger, ValidationPipe; `overrides` для multer/js-yaml — актуальны ли |
| 2 | HAN-212 `chore/han-212-ai-sdk` | `@anthropic-ai/sdk` 1.x, `openai` 7 | `messages.create`, `chat.completions.create`; классы ошибок в `ai-gateway/internal/error-classifier.ts`, `transient.ts`; `usage.ts` (токены → стоимость); уточнения — в разделе «HAN-212: уточнения» ниже |
| 3 | HAN-213 `chore/han-213-infra-deps` | `helmet` 9, `ioredis` 6, `file-type` 22, `dotenv` 18 + все миноры/патчи | `app.setup.ts` (helmet), `config/redis.ts`, throttler-storage-redis совместим с ioredis 6, `bill/receipt-image.ts` (file-type, ESM), `main.ts` (dotenv) |
| 4 | HAN-214 `chore/han-214-ts-types` | `@types/node` 22 → 24, `@types/supertest` 7, `typescript` — последняя 6.x | type-check, ts-jest/ts-node/typescript-eslint на TS 6 |

## HAN-212: уточнения (2026-12-22)

Цели: `@anthropic-ai/sdk` ^0.95 → ^1.24, `openai` ^6.37 → ^7.80. Что из changelog'ов касается нас:

- **Anthropic 1.0 шлёт API-версию 2026-10-21** (`anthropic-version`). На ней `temperature`/`top_p`/`top_k`
  дают 400 — мы их не шлём. Ключ уходит как `Authorization: Bearer`, а не `X-Api-Key` — прокси и
  заглушек, читающих `X-Api-Key`, у нас нет.
- **Anthropic 1.24: новый `stop_reason: schema_enforcement_failed`.** Решение владельца: явная ветка в
  `anthropic.provider.ts` → `InvalidResponseError` с понятным сообщением и usage (код `INVALID_RESPONSE`,
  переключение на следующего провайдера). Отдельного кода ошибки и миграции enum не делаем.
- **Anthropic 1.18: `APIConnectionError` — подкласс `APIError`.** Порядок проверок в `isTransient` /
  `classifyError` закрепить тестами (таймаут → не transient, обрыв связи → transient).
- **OpenAI 7:** Node ≥ 22 (Docker на 24), `APIError.headers` — Web `Headers` (наш `retryAfterMs` так и
  читает), новые peer-зависимости опциональны. DeepSeek — тот же клиент с `baseURL`.
- **Тесты формы ответа.** В `providers/__fixtures__` записанных ответов нет (только fake-провайдер),
  спеки провайдеров мокают SDK целиком, так что смена SDK их не проверяет. Решение владельца: по одному
  тесту на SDK — настоящий клиент с подменённым `fetch` возвращает ответ в форме текущего API;
  проверяем текст, usage, stop reason и заголовки запроса (`anthropic-version: 2026-10-21`, Bearer у
  Anthropic). Полные контрактные тесты — HAN-12, живые вызовы — HAN-225.

## Проверка в каждом PR

- Перед обновлением — migration guide / changelog пакета.
- `npm run verify` и `npm run test:e2e` зелёные (локально и в CI); `npm run build`.
- `npm audit` не хуже, чем в `dev`; после HAN-211 — без пунктов от `@nestjs/cli`.

## Dependabot (HAN-15)

Закрыть с причиной: `dotenv-18.0.9` — в HAN-213; `typescript-7.0.2` — TS 7 отложен (HAN-214);
`testcontainers-12.2.1` — пакета нет в `package.json`; `@eslint/js-10.0.1`, `@swc/core-1.16.20` — уже
покрыты текущими версиями / минорами HAN-213.

## Оставлено исполнителю

- Точная версия TS 6.x и способ исправления типовых ошибок после обновлений.
- Нужны ли ещё `overrides` в `package.json` после NestJS 12 (убрать, если уязвимость закрыта апстримом).
- Если пакет требует правок кода шире механических — остановиться и вынести в отдельную задачу.
