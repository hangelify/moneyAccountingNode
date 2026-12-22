# HAN-186 Server Major Dependency Upgrades — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring server dependencies up to their current majors (except TS 7 and MikroORM tags) in four sequential PRs, with every PR green on `npm run verify` and e2e.

**Architecture:** No new code. Each PR is a branch from fresh `dev`; it bumps one group in `package.json`, regenerates `package-lock.json`, and fixes only what the bump breaks. The next PR starts only after the previous one is merged into `dev`.

**Tech Stack:** NestJS 11→12, TypeScript 5.9→6.0.x, MikroORM 7, BullMQ, ioredis, Jest + ts-jest, Node 24.

**Spec:** `docs/superpowers/specs/2026-12-09-han-186-server-major-deps-design.md`

## Global Constraints

- Node stays **24** (Docker `node:24-alpine`, `.nvmrc`, `engines: ">=24"`); `@types/node` → `^24`.
- TypeScript → **`~6.0.3`** (pin minor: `typescript-eslint@8.75` requires `<6.1.0`, `@nestjs/cli@12` bundles `~6.0.2`, ts-jest requires `<7`). **No TypeScript 7.**
- MikroORM untouched (npm `latest` tag = 6.x is not lag).
- No Docker image / GitHub Actions / Postgres / Redis image changes (HAN-15).
- No live AI calls and no manual smoke (HAN-225).
- Branch names: `chore/han-<N>-<slug>`; PR body `Fixes HAN-<N>`; base `dev`. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Change only what a bump breaks. If a package needs code changes beyond mechanical fixes (renamed import, changed type, changed option name), stop and report — it becomes a separate Linear task.
- Every task's gate: `npm run verify` (type-check, lint, arch, dup, knip, unit tests) and `npm run build`. Every PR's gate additionally: `npm run test:e2e` (needs local Postgres + Redis from `docker-compose.yml`).

## Review Focus

1. **Shutdown order under NestJS 12** (hooks now run by module hierarchy, not import order): on SIGTERM, Redis connections closed before `bill-events.hub` / `bill-events.publisher` / BullMQ worker → "Connection is closed" errors or non-zero exit. Expected: clean exit 0, no error logs. Pinned in Task 2 Step 6.
2. **Built app actually boots** (`node dist/main`) with ESM-published `@nestjs/*` under our CommonJS output — CI only checks `dist/main.js` exists. Pinned in Task 2 Step 6.
3. **`@nest-lab/throttler-storage-redis@1.2.0` peer range stops at Nest 11** → `npm ci` fails with ERESOLVE in Docker/CI. Expected: install succeeds without `--legacy-peer-deps`, throttling still returns 429. Pinned in Task 2 Step 2 and Step 5.
4. **`dotenv` 18 still loads `.env`** at real startup (tests set env themselves via `test/setup/setup-env.ts`). Pinned in Task 5 Step 5.
5. **AI SDK error classes**: retry/transient classification (`isTransient`, `retryAfterMs`, `error-classifier`) must keep mapping 429/5xx/timeout/connection errors after the SDK majors change error constructors. Pinned in Task 4 Step 3.

---

## PR 1 — HAN-211 (branch `chore/han-211-nestjs-12`, already created from `dev` 268a3a9, spec committed `be80316`)

### Task 1: TypeScript 6.0

**Files:**
- Modify: `package.json` (`devDependencies.typescript`), `package-lock.json`
- Modify (only if TS 6 reports a deprecation): `tsconfig.json`

**Interfaces:** Produces: TS `~6.0.3` toolchain that Task 2 (`@nestjs/cli@12`, `@nestjs/swagger@12`) requires.

- [ ] **Step 1:** `npm install -D typescript@~6.0.3`
- [ ] **Step 2:** Run `npm run type-check`. TS 6 deprecates `baseUrl`; nothing in `src/test/scripts` imports via `src/...` and there are no `paths`, so if it errors on `baseUrl`, delete `"baseUrl": "./"` from `tsconfig.json` (do **not** add `ignoreDeprecations`). Fix any other new errors mechanically.
- [ ] **Step 3:** Run `npm run verify && npm run build`. Expected: all green, `dist/main.js` exists.
- [ ] **Step 4:** Commit `chore(deps): typescript 6.0 (HAN-211)`.

### Task 2: NestJS 12

**Files:**
- Modify: `package.json`, `package-lock.json`
- Modify (only as the migration guide / compiler requires): files under `src/` using changed Nest APIs

**Interfaces:** Consumes Task 1's TS 6.

- [ ] **Step 1:** Read https://docs.nestjs.com/migration-guide (v11→12) and note every item touching: lifecycle hook order, `@nestjs/schedule` 12 (`@Cron` in `draft-cleanup.service.ts`, `bill-batch.sweeper.ts`, `retention.service.ts`), `@nestjs/swagger` 12 (`app.setup.ts`, DTO decorators), `@nestjs/jwt`/`passport` 12 (guards), `@nestjs/testing` 12, express adapter. Write the list into the PR description later.
- [ ] **Step 2:** Install together:
  `npm install @nestjs/common@^12 @nestjs/core@^12 @nestjs/platform-express@^12 @nestjs/swagger@^12 @nestjs/jwt@^12 @nestjs/passport@^12 @nestjs/schedule@^12 @nestjs/bullmq@^12 @nestjs/throttler@^6.8.0`
  `npm install -D @nestjs/cli@^12 @nestjs/schematics@^12 @nestjs/testing@^12`
  If ERESOLVE on `@nest-lab/throttler-storage-redis` (peer `@nestjs/* ≤11`), add to `package.json` `overrides`:
  ```json
  "@nest-lab/throttler-storage-redis": {
    "@nestjs/common": "$@nestjs/common",
    "@nestjs/core": "$@nestjs/core"
  }
  ```
  then re-run install. Never use `--legacy-peer-deps` (Docker runs plain `npm ci`).
- [ ] **Step 3:** Existing `overrides` for `multer` (under `@nestjs/platform-express`) and `js-yaml` (under `@nestjs/swagger`): run `npm ls multer js-yaml`; if the new Nest versions already depend on ≥ the pinned versions, remove those override entries; otherwise keep them. Run `rm -rf node_modules && npm ci` to prove the lockfile installs cleanly.
- [ ] **Step 4:** `npm run verify`. Fix compile/test failures mechanically per Step 1's list. Expected: green.
- [ ] **Step 5:** `docker compose up -d postgres redis` then `npm run test:e2e`. Expected: green, including `auth-lockout`, `http-hardening`, `parse-photo-limits` (429 path through Redis throttler storage), `bill-batch` (BullMQ).
- [ ] **Step 6 (Review Focus 1, 2):** `npm run build`, then start `node dist/main` with local `.env` (Postgres + Redis up). Expected: log line that Nest application successfully started, `curl -s -o /dev/null -w '%{http_code}' localhost:$PORT/` returns a non-5xx code. Send `kill -TERM <pid>`; expected: process exits with code 0 and no `error`/`Connection is closed` lines in output. If the order is wrong, fix by making the closing provider depend on the Redis provider (module import hierarchy), not by sleeps.
- [ ] **Step 7:** `npm audit` — expected: no advisories whose path goes through `@nestjs/cli`; total not worse than on `dev`.
- [ ] **Step 8:** Commit `chore(deps): NestJS 12 (HAN-211)`.

### Task 3: class-validator 0.15

**Files:** Modify: `package.json`, `package-lock.json`; DTOs under `src/modules/**/dto/` only if the compiler or tests demand.

- [ ] **Step 1:** Read the class-validator 0.15 changelog (GitHub releases) for breaking changes to decorators the DTOs use (`grep -rhoE "@Is[A-Za-z]+|@(Min|Max|Length|Matches|ValidateNested|Type)" src | sort -u`).
- [ ] **Step 2:** `npm install class-validator@^0.15.1`
- [ ] **Step 3:** `npm run verify && npm run test:e2e`. Expected: green (e2e DTO validation 400s unchanged).
- [ ] **Step 4:** Commit `chore(deps): class-validator 0.15 (HAN-211)`.

### Task 3a: Open PR 1

- [ ] `git push -u origin chore/han-211-nestjs-12`; `gh pr create --base dev` titled `chore(deps): NestJS 12, TypeScript 6, class-validator 0.15 (HAN-211)`, body: `Fixes HAN-211`, migration-guide items checked, override decisions (Step 2/3), shutdown check result, `npm audit` before/after, attribution line.
- [ ] Linear: HAN-211 → In Review with PR link comment. **Stop; wait for owner merge.** After merge: HAN-211 → Done with merge hash.

---

## PR 2 — HAN-212 (branch `chore/han-212-ai-sdk` from fresh `dev`)

### Task 4: Anthropic SDK 1.x and OpenAI 7

**Files:**
- Modify: `package.json`, `package-lock.json`
- Modify only as needed: `src/modules/ai-gateway/providers/{anthropic,openai,deepseek}.provider.ts`, `providers/usage.ts`, `internal/error-classifier.ts`, `internal/transient.ts` and their `*.spec.ts`

**Interfaces:** Provider public contract unchanged: `LlmRequest → LlmResponse` (`src/modules/ai-gateway/types/llm-request.ts`).

- [ ] **Step 1:** Read migration notes: `@anthropic-ai/sdk` 0.95 → 1.x (CHANGELOG / MIGRATION.md in the repo `anthropics/anthropic-sdk-typescript`) and `openai` 6 → 7 (`openai/openai-node` MIGRATION/CHANGELOG). Note changes to: `messages.create`, `chat.completions.create`, request options (timeout/signal/maxRetries), `usage` fields, error classes (`APIError`, `RateLimitError`, `APIConnectionError`, `APIConnectionTimeoutError`, `InternalServerError`) and their constructors/`headers` type.
- [ ] **Step 2:** Create branch: `git fetch && git checkout -b chore/han-212-ai-sdk origin/dev`; Linear HAN-212 → In Progress + branch comment. `npm install @anthropic-ai/sdk@^1 openai@^7`
- [ ] **Step 3 (Review Focus 5):** Run `npx jest src/modules/ai-gateway`. The specs in `internal/transient.spec.ts` and `internal/error-classifier.spec.ts` construct real SDK error instances; adapt only their construction to the new constructors, keeping every existing assertion (status 429 → transient with `retryAfterMs` from `retry-after` header; 5xx → transient; connection error → transient; connection **timeout → not transient** (billed, fail over instead); 400/401 → not transient). Anthropic 1.18 made `APIConnectionError` a subclass of `APIError`: add a test that an Anthropic `APIConnectionError` is still transient and an `APIConnectionTimeoutError` is still not, in both `isTransient` and `classifyError`. If no spec covers `retry-after` header parsing for **both** SDKs, add one test per SDK:
  ```ts
  it('reads retry-after from <sdk> RateLimitError', () => {
    const err = /* new SDK RateLimitError with headers { 'retry-after': '2' } */;
    expect(isTransient(err)).toBe(true);
    expect(retryAfterMs(err)).toBe(2000);
  });
  ```
- [ ] **Step 4:** Fix provider/usage code for any changed types. (Correction 2026-12-22: `providers/__fixtures__` holds no recorded responses — only the fake provider and call bounds; provider specs mock the SDK client with `jest.mock`. Keep their assertions unchanged.)
- [ ] **Step 4a — `schema_enforcement_failed` (owner's decision 2026-12-22), test first:** in `anthropic.provider.spec.ts` add a case: mocked `messages.create` returns `stop_reason: 'schema_enforcement_failed'` with usage → `complete()` rejects with `InvalidResponseError` (not `TruncatedResponseError`/`RefusalError`) whose message names the stop reason and whose `usage` is set. Then in `anthropic.provider.ts` add the branch next to the `refusal` one, before `JSON.parse`: `throw new InvalidResponseError(\`Anthropic could not satisfy the output schema (stop_reason=${stopReason})\`, text, usage)`. No new `AiAttemptErrorCode`, no migration.
- [ ] **Step 4b — SDK wire tests (owner's decision 2026-12-22), one per SDK:** new spec files `providers/anthropic.wire.spec.ts` and `providers/openai.wire.spec.ts` (no `jest.mock` of the SDK). Build the real provider with a test `fetch` passed through the client options (`new Anthropic({ apiKey, maxRetries: 0, fetch })` / same for OpenAI — if the constructor is private to the provider, add an optional client-options seam used only by tests, or set the SDK's `fetch` via the provider's existing constructor path; pick the smallest change). The fake `fetch` records the request and returns a JSON body in the current API shape:
  - Anthropic: `{ id, type: 'message', role: 'assistant', model, content: [{ type: 'thinking', thinking: '…', signature: 's' }, { type: 'text', text: '{"a":1}' }], stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 34 } }` → expect `text === '{"a":1}'`, `json` parsed, `usage` 12/34, `stopReason === 'end_turn'`; request headers: `anthropic-version: 2026-10-21`, `authorization: Bearer <key>`; body has no `temperature`, has `output_config.format.type === 'json_schema'` when `jsonSchema` is set.
  - OpenAI: `{ id, object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: '{"a":1}', refusal: null }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 } }` → same expectations; body has `response_format.type === 'json_schema'`, `max_completion_tokens` when set.
  - One 429 case per SDK: fake `fetch` returns status 429 with `retry-after: 2` → the error the provider sees gives `isTransient === true`, `retryAfterMs === 2000` (attempts = 1 so the test does not wait).
- [ ] **Step 5:** `npm run verify && npm run test:e2e`. Expected: green.
- [ ] **Step 6:** Commit `chore(deps): anthropic sdk 1.x, openai 7 (HAN-212)`; push; PR `Fixes HAN-212` to `dev`, body lists SDK changes that affected code and anything HAN-225 must check live. Linear → In Review. **Stop; wait for merge.** Then → Done with hash.

---

## PR 3 — HAN-213 (branch `chore/han-213-infra-deps` from fresh `dev`)

### Task 5: helmet 9, ioredis 6, file-type 22, dotenv 18

**Files:**
- Modify: `package.json`, `package-lock.json`
- Modify only as needed: `src/app.setup.ts` (helmet), `src/config/redis.ts`, `src/modules/auth/auth.module.ts`, `src/modules/auth/login-lockout/login-attempt.store.ts`, `src/modules/bill/batch/bill-events.{hub,publisher}.ts`, `src/modules/bill/batch/bill-batch.module.ts` (ioredis), `src/modules/bill/receipt-image.ts` (file-type), `src/main.ts` (dotenv)

- [ ] **Step 1:** Branch `chore/han-213-infra-deps` from `origin/dev`; Linear HAN-213 → In Progress + comment. Read changelogs: helmet 9 (default header changes), ioredis 6 (import style, `RedisOptions` changes, Node floor), file-type 22 (`fileTypeFromBuffer` API / supported types incl. HEIC), dotenv 18 (default logging, `config` import).
- [ ] **Step 2:** `npm install helmet@^9 ioredis@^6 file-type@^22 dotenv@^18`. Confirm `npm ls ioredis` resolves a single ioredis 6 for our code, `@nest-lab/throttler-storage-redis` (peer `>=5`) and `bullmq` (bullmq may keep its own nested ioredis — acceptable, note it in PR).
- [ ] **Step 3:** `npm run verify`. `receipt-image.spec.ts` must stay green unchanged (JPEG/PNG/HEIC accepted, non-images rejected).
- [ ] **Step 4:** `npm run test:e2e`. `http-hardening.e2e-spec.ts` must stay green; if helmet 9 changed a default header that the spec asserts, keep our previous header value via explicit `helmet({...})` options rather than editing the assertion, unless the new default is strictly safer — then update the assertion and say so in the PR.
- [ ] **Step 5 (Review Focus 4):** `npm run build && node dist/main` with values only in `.env` (no exported env vars). Expected: app starts (env loaded) and dotenv prints no unexpected banner into prod logs; if dotenv 18 logs by default, pass `quiet: true` via `import { config } from 'dotenv'; config({ quiet: true })` in `src/main.ts`.
- [ ] **Step 6:** Commit `chore(deps): helmet 9, ioredis 6, file-type 22, dotenv 18 (HAN-213)`.

### Task 6: Minor and patch updates

**Files:** Modify: `package.json`, `package-lock.json`

- [ ] **Step 1:** `npm update` (stays within `^` ranges: aws-sdk, mikro-orm 7.2.x, bullmq, nodemailer, sharp, jest, eslint, prettier, knip, squawk-cli, dependency-cruiser, swc, supertest, globals, eslint-config-prettier, typescript-eslint 8.x). Then raise the `package.json` floors to the installed versions for the direct deps that moved.
- [ ] **Step 2:** `npm run verify && npm run test:e2e && npm run build`. If prettier/eslint minors change formatting or add lint errors, fix with `npm run format` / `npm run lint` in a separate commit `style: apply prettier/eslint updates (HAN-213)`. `typescript-eslint` must stay `<` the version requiring TS ≥6.1 — check `npm view typescript-eslint peerDependencies.typescript` covers `6.0.x`.
- [ ] **Step 3:** Commit `chore(deps): minor and patch updates (HAN-213)`; push; PR `Fixes HAN-213`; close Dependabot PR/branches `dotenv-18.0.9`, `@eslint/js-10.0.1`, `@swc/core-1.16.20` with comment "superseded by #<PR> (HAN-213)". Linear → In Review. **Stop; wait for merge.** Then → Done with hash.

---

## PR 4 — HAN-214 (branch `chore/han-214-ts-types` from fresh `dev`)

### Task 7: @types/node 24, @types/supertest 7, latest TS 6.0.x

**Files:** Modify: `package.json`, `package-lock.json`; test files only if `@types/supertest` 7 changes types.

- [ ] **Step 1:** Branch from `origin/dev`; Linear HAN-214 → In Progress + comment. `npm install -D @types/node@^24 @types/supertest@^7 typescript@~6.0`
- [ ] **Step 2:** `npm run verify && npm run test:e2e && npm run build`. Expected: green; also `docker build --target test .` green (Dockerfile test stage runs lint, type-check, unit tests on `node:24-alpine`).
- [ ] **Step 3:** `npm outdated`. Expected major lag only for: `typescript` (7.x — deferred), `@mikro-orm/*` (tag), and anything listed in the PR with a reason.
- [ ] **Step 4:** Commit `chore(deps): @types/node 24, @types/supertest 7 (HAN-214)`; push; PR `Fixes HAN-214`. Close Dependabot `typescript-7.0.2` ("TS 7 deferred until 7.1 API; see HAN-214") and `testcontainers-12.2.1` ("package no longer a dependency"). Linear → In Review. **Stop; wait for merge.** Then HAN-214 → Done; HAN-186 → Done with summary comment; comment in HAN-15 listing closed branches.
