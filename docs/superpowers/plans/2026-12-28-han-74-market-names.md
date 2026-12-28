# HAN-74 Market Names Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A market is a group ("Linella") with many recorded names ("Linella 222"), so a bank terminal, a branch and a receipt lead to one market.

**Architecture:** A new table `market_names` holds the names with their normalized `key`. Plain functions in the `market` module look names up and record them under a per-household advisory lock; `MarketService.findOrCreate` and the market endpoints use them. A command compiled into `dist` fills the names of existing markets and merges old duplicates.

**Tech Stack:** NestJS, MikroORM 7 (legacy decorators), PostgreSQL 16, Jest.

**Spec:** `docs/superpowers/specs/2026-12-28-han-74-market-names-design.md`

## Global Constraints

- Lookup order, live markets of the household only: market name → recorded name → `key` → market named `display` → create with the name `display`. Names compare with `lower()` in SQL.
- One `key` leads to one live market. A name whose `key` is taken is recorded with `key = null`.
- Names and `display` are cut to 255 characters.
- `MarketService`'s constructor stays `(marketRepository, em)`: about 20 specs build it by hand.
- No new endpoint, response field or change of the front. No import code (HAN-78, HAN-81), no category rules (HAN-73).
- The migration only creates the table; it moves no data.
- Migrations follow README «Rules for new migrations». Never edit an older migration, nor the snapshot by hand.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, jscpd, Squawk or tsconfig settings or baselines. `knip.json` gets one entry, `src/cli/*.ts`.
- This checkout is a parallel copy: Node 24 (`nvm use 24`), and every database command goes through `node with-env.mjs`. Never `docker compose`, never the database `accounting`, never `migration:fresh` outside a scratch database.
- End every commit message with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. **The old version deletes a market during the deploy** and leaves its names behind: they must not hold the name or the `key`. Pinned by `takes over a name of a deleted market` (Task 2).
2. **Old duplicates used before the command runs:** «Linella 222» gets the `key` first, «Linella» gets null; the command must still merge them. Pinned in Task 5.
3. **A manual bill changes its market or loses it:** the old printed name must not stay on the bill. Pinned in Task 3.
4. **A chain of names:** A shares a `key` with B, B another one with C. All three become one market in one run. Pinned in Task 5.
5. **The command meets a bill being confirmed:** a deadlock is retried, and an error in one household does not undo the others. Pinned in Task 5.

---

### Task 1: Table

**Files:**
- Create: `src/entities/market-name.entity.ts`, `src/types/market-name-source.enum.ts`, `src/migrations/Migration20261228120000_AddMarketNames.ts`
- Modify: `src/migrations/.snapshot-accounting.json` (generated)
- Test: `test/market-names-schema.int-spec.ts`

**Interfaces:**
- Produces: `enum MarketNameSource { RECEIPT = 'receipt', MANUAL = 'manual', BANK = 'bank', BACKFILL = 'backfill' }`; entity `MarketName` with `household`, `market`, `name: string`, `key?: string | null`, `source`, `created_at`.

- [ ] **Step 1: Write the failing test** `market-names-schema.int-spec.ts`, modelled on `test/bank-import-schema.int-spec.ts`:
  - the same name in another case in one household → `23505`, `market_names_household_id_lower_name_unique`; in another household it is accepted;
  - two names with one `key` for one market are accepted;
  - deleting the market row, and deleting the household row, removes its names;
  - the migration runs down and up.

- [ ] **Step 2: Run it**

Run: `node with-env.mjs npm run test:e2e -- market-names-schema`
Expected: FAIL, relation `market_names` does not exist.

- [ ] **Step 3: Write the entity and the migration.** The entity follows `market.entity.ts` for expression indexes and foreign key names. The migration follows `Migration20261224120000_AddBankImports.ts`: timeouts first, everything in one transactional migration, `down` drops the table and the type.

```sql
create type "market_name_source" as enum ('receipt', 'manual', 'bank', 'backfill');
create table "market_names" (
  "id" uuid not null default gen_random_uuid(),
  "household_id" uuid not null,
  "market_id" uuid not null,
  "name" varchar(255) not null,
  "key" text null,
  "source" "market_name_source" not null,
  "created_at" timestamptz not null default now(),
  primary key ("id"),
  constraint "market_names_household_id_fkey" foreign key ("household_id")
    references "households" ("id") on update no action on delete cascade,
  constraint "market_names_market_id_fkey" foreign key ("market_id")
    references "markets" ("id") on update no action on delete cascade
);
create unique index "market_names_household_id_lower_name_unique" on "market_names" ("household_id", lower("name"));
create index "market_names_household_id_key_index" on "market_names" ("household_id", "key") where "key" is not null;
create index "market_names_market_id_index" on "market_names" ("market_id");
```

A comment on the entity says why `key` has no unique index (one market has many names with one key) and that `market-names.ts` keeps the rule.

- [ ] **Step 4: Generate the snapshot and check the migration on a scratch database.** Get the snapshot from `migration:create` on the scratch database, then replace the generated migration file with the one above.

```bash
node with-env.mjs sh -c 'docker exec keyword_suggestion_postgres createdb -U "$DB_USER" accounting_han74'
DB_NAME=accounting_han74 node with-env.mjs npm run migration:up
DB_NAME=accounting_han74 node with-env.mjs npm run migration:check
DB_NAME=accounting_han74 node with-env.mjs npm run migration:drift
MIGRATIONS_BASE=origin/dev node with-env.mjs npm run migrations:lint
node with-env.mjs sh -c 'docker exec keyword_suggestion_postgres dropdb -U "$DB_USER" accounting_han74'
```

Expected: every command exits 0; drift prints no SQL.

- [ ] **Step 5: Run the test again** (command of step 2). Expected: PASS.

- [ ] **Step 6: Commit** `feat(market): a table of market names (HAN-74)`

---

### Task 2: Lookup and the market endpoints

**Files:**
- Create: `src/modules/market/market-names.ts`
- Modify: `src/modules/market/market.service.ts`
- Test: `src/modules/market/market-names.int-spec.ts`, `src/modules/market/market.service.spec.ts`

**Interfaces:**
- Consumes: `MarketNameSource` (Task 1), `normalizeMerchant` from `src/common/utils/merchant-name.ts`.
- Produces:

```ts
// market-names.ts, internal to the module
export const MAX_NAME = 255;
/** pg_advisory_xact_lock(hashtext('household-market-names:' || id)) */
export function lockMarketNames(tx: EntityManager, householdId: string): Promise<void>;
export interface FoundMarket { market_id: string; /** The name itself is in market_names. */ recorded: boolean }
/** Keyed by the name as passed. Writes nothing; one query for any number of names. */
export function lookupMarkets(em: EntityManager, householdId: string, names: string[]): Promise<Map<string, FoundMarket>>;
/** Needs the lock. */
export function recordName(tx: EntityManager, args: { householdId: string; marketId: string; name: string; source: MarketNameSource }): Promise<void>;

// MarketService
findOrCreate(em, householdId, dto, source: MarketNameSource = MarketNameSource.MANUAL): Promise<Market>;
/** For the import preview (HAN-78, HAN-80): name → market id; unknown and blank names are absent. */
findByNames(householdId: string, names: string[]): Promise<Map<string, string>>;
```

- [ ] **Step 1: Write the failing tests** in `market-names.int-spec.ts`. `clearMarkets` needs no change (the cascade clears `market_names`). Add a helper `namesOf(marketId)` → `[name, key, source][]`.

| Test | Assertion |
|---|---|
| `finds the receipt's market for a bank name` | market «Lidl» made by `findOrCreate('Lidl', …, RECEIPT)`; `findOrCreate('LIDL 1234 CHISINAU', …, BANK)` returns its id; names are `['Lidl','lidl','receipt']` and `['LIDL 1234 CHISINAU','lidl','bank']` |
| `makes one group of two branches` | «Linella 222», then «Linella 35» → one id, `market.name` is `Linella`, both names recorded |
| `finds a market by a name with another key` | insert the name «MOLDRETAIL GROUP» with `key` `moldretail` for «Linella»; «MOLDRETAIL L-01/7» → Linella |
| `prefers the market's own name` | «Linella» and, by `createMarket`, «Linella 222»; `findOrCreate('linella 222')` → the second |
| `finds a market that has no names yet` | `insertMarket('Linella')`; «Linella 222» → its id, name recorded with the key |
| `records a name once` | the same name twice in different case → one row, first spelling |
| `takes over a name of a deleted market` | name rows left on a soft-deleted market: `findOrCreate` of that name makes a new market, the row points at it with its key |
| `keeps households apart` | the same name in two households → two markets, each with its own name |
| `gives concurrent branches one market` | as `gives concurrent calls one market`, with «Linella 222» and «Linella 35» |
| `cuts a long name` | 300 characters → no error, stored name is 255 long |
| `creates a market next to a taken key` | `createMarket('Linella 222')` beside «Linella»: name kept as typed, its row has `key` null, the key stays with Linella |
| `keeps the old name after a rename` | `updateMarket` «Moldretail» → «Linella»: both names lead to it; also when the market had no names before |
| `does not take a key by a rename` | rename «Metro» → «Linella 222» beside «Linella»: `key` null |
| `releases names on delete` | after `softDeleteMarket` no rows; the next `findOrCreate` makes a new market |
| `findByNames writes nothing` | known, unknown and blank names: map holds only the known; `market_names` and `markets` counts unchanged; the query count is the same for 1 and 20 names (`queries` helper as in `bill-confirm.int-spec.ts`) |

Existing tests in the file must stay green unchanged.

- [ ] **Step 2: Run them**

Run: `node with-env.mjs npm run test:e2e -- market-names.int`
Expected: the new tests FAIL.

- [ ] **Step 3: Implement `market-names.ts`.**
  - `lookupMarkets`: pass `[{ name, key, display }]` as one `jsonb` parameter read with `jsonb_to_recordset` (knex would expand an array), and take the first of the four matches with `coalesce` over scalar subqueries. Every match joins `markets` with `deleted_at is null`.
  - `recordName`: `insert … on conflict (household_id, lower(name)) do update` that takes the row over only when its market is deleted; otherwise the row stays as it is. `key` is written only when no name of another live market holds it.

- [ ] **Step 4: Use them in `MarketService`.**
  - `findOrCreate`: look up; found and `recorded` → return without a lock. Otherwise lock, look up again, insert the market when still missing (keep today's `ON CONFLICT … DO NOTHING` and read-back, as the previous version takes no lock during a deploy), record the name. City, country and address go only into a new market. The method's comment states the order.
  - `createMarket`, `updateMarket`, `softDeleteMarket`: each in `em.transactional`, lock first, then today's checks and writes, then the names. A rename records the previous name before the new one.
  - Adapt the mocks of `market.service.spec.ts` (`transactional` calls back with `em`, `getConnection().execute` resolves `[]`); keep its assertions.

- [ ] **Step 5: Run**

Run: `node with-env.mjs npm run test:e2e -- market-names name-uniqueness household-isolation` and `npx jest src/modules/market`
Expected: PASS.

- [ ] **Step 6: Commit** `feat(market): one market for all its names (HAN-74)`

---

### Task 3: Bills keep the printed name

**Files:**
- Modify: `src/modules/bill/bill-crud.service.ts` (`updateBill`, `confirmBill`, `resolveMarket`), `src/modules/bill/manual-bill-batch.service.ts`, `src/modules/bill/bill-move.service.ts`
- Test: `bill-update.int-spec.ts`, `bill-confirm.int-spec.ts`, `manual-bill-batch.int-spec.ts`, `bill-move.int-spec.ts` in `src/modules/bill`

**Interfaces:**
- Consumes: `findOrCreate(em, householdId, dto, source)`.

Rule for `bills.market_name_raw`: a `photo` bill keeps what the model read. Any other bill gets the typed `new_market.name`, and `null` when `market_id` is given or cleared; an update that names no market leaves it.

- [ ] **Step 1: Fix names in existing tests.** `Lidl ${randomUUID()}` now means the market «Lidl», shared by the tests of one household. In `bill-update.int-spec.ts` and `bill-confirm.int-spec.ts` replace such names with distinct words that have no digits, so each test makes its own market.

- [ ] **Step 2: Write the failing tests**

| File | Test | Assertion |
|---|---|---|
| update | `keeps the typed branch of a manual bill` | `new_market` «Linella 222» → `market.name` `Linella`, `market_name_raw` `Linella 222` |
| update | `forgets the branch with the market` | then `market_id: null` → raw null; again «Linella 222», then `market_id` of another market → raw null |
| update | `leaves the branch when the market is not sent` | `description` only → raw unchanged |
| update | `keeps what the receipt said` | photo bill with raw «LINELLA SRL», `new_market` «Lidl» → raw unchanged |
| confirm | `records a receipt's market name` | `new_market` «Linella 222» → name row with source `receipt`, raw unchanged |
| batch | `puts two branches in one market` | rows «Linella 222» and «Linella 35» → one market, each bill has its own raw; a row with `market_id` → raw null |
| move | `finds the target's market by its key` | bill of the market «Linella 222» (inserted by SQL) moved to a household with «Linella» → that market; empty raw becomes «Linella 222», a filled raw stays |

- [ ] **Step 3: Run them**

Run: `node with-env.mjs npm run test:e2e -- bill-update bill-confirm manual-bill-batch bill-move`
Expected: the new tests FAIL.

- [ ] **Step 4: Implement.** Source is `RECEIPT` when `bill.source` is `photo`, else `MANUAL`; batch and move pass `MANUAL`. In the move's `UPDATE bills`, fill an empty `market_name_raw` with the source market's name when it differs from the target market's name ignoring case.

- [ ] **Step 5: Run** the command of step 3, then `node with-env.mjs npm run test:e2e -- bill manual household-shared`. Expected: PASS.

- [ ] **Step 6: Commit** `feat(bill): bills keep the printed name of their market (HAN-74)`

---

### Task 4: Names in a budget copy

**Files:**
- Modify: `src/modules/household/household-copy.ts`, `src/modules/household/household-copy-columns.ts`
- Test: `src/modules/household/household-copy.int-spec.ts`

- [ ] **Step 1: Write the failing test** `copies the names of markets`: a market with two names, one with `key` null → the copy has both with the same `name`, `key`, `source`, `created_at`, new ids, the copy's `household_id` and the copied market's id; the source rows are unchanged; a second copy from the same maps has its own rows.

- [ ] **Step 2: Run it**

Run: `node with-env.mjs npm run test:e2e -- household-copy`
Expected: FAIL, the copy has no names.

- [ ] **Step 3: Implement.** Add `market_names` to `CopiedTable`, `COPIED_COLUMNS` (all seven columns) and `COPY_ORDER` right after `markets`; `from` joins `map_markets`, `id` is `gen_random_uuid()`. No map of its own: nothing refers to a name.

- [ ] **Step 4: Run** the command of step 2. Expected: PASS, including `COPIED_COLUMNS matches the schema`.

- [ ] **Step 5: Commit** `feat(household): a budget copy keeps its market names (HAN-74)`

---

### Task 5: The command

**Files:**
- Create: `src/modules/market/market-names-plan.ts` (pure), `src/modules/market/market-names-rebuild.ts` (database), `src/cli/market-names.ts` (arguments and output)
- Modify: `src/modules/market/index.ts`, `package.json`, `knip.json`, `README.md`
- Test: `src/modules/market/market-names-plan.spec.ts`, `src/modules/market/market-names-rebuild.int-spec.ts`

**Interfaces:**
- Consumes: `lockMarketNames`, `recordName` (Task 2).
- Produces:

```ts
// market-names-plan.ts
export interface MarketRow { id: string; name: string; created_at: Date; bills: number } // live; bills not deleted
export interface NameRow { market_id: string; name: string; key: string | null }
export interface MarketNamesPlan {
  merges: { keys: string[]; keeper: MarketRow; losers: MarketRow[] }[];
  renames: { id: string; from: string; to: string }[];
  /** One market whose names now have several keys: reported, never changed. */
  splits: { id: string; name: string; keys: string[] }[];
  /** Every name row after the run that is new or differs. */
  names: { market_id: string; name: string; key: string | null }[];
}
export function planMarketNames(markets: MarketRow[], names: NameRow[], skip: ReadonlySet<string>): MarketNamesPlan;

// market-names-rebuild.ts, exported from index.ts
export function rebuildMarketNames(em: EntityManager, opts: { apply: boolean; skip: string[]; householdIds?: string[] }):
  Promise<{ household_id: string; household_name: string; plan: MarketNamesPlan; error?: string }[]>;
```

Rules of the plan:

1. Each market has its recorded names plus its own name (new rows get source `backfill`). Keys are computed anew, also for rows with `key` null.
2. Markets that share a key, directly or through a chain, are one group. A key in `skip` joins nothing; it stays with the market that holds it, else goes to the first in keeper order, and the others' rows get null. A market that has a skipped key is not renamed.
3. Keeper order: own name equals its `display` ignoring case, then more bills, then older, then smaller id.
4. After a merge the keeper is renamed to the `display` of its own name when they differ by more than case and no other remaining market has that name. Single markets too. The new name is a name row as well. Bills of a renamed market with an empty `market_name_raw` get its previous name.

- [ ] **Step 1: Write the failing unit tests** for `planMarketNames`:
  - «Linella» (1 bill) + «Linella 222» (5 bills) → keeper «Linella», no rename;
  - «Linella 222» (1) + «Linella 35» (5) → keeper «Linella 35», renamed to «Linella»;
  - equal bills → the older one;
  - single «Linella 222» → rename; «OVICO» and «Casa Curata» → no rename;
  - rename target used by a market that a skip keeps → no rename;
  - a chain: A {`moldretail`}, B {`moldretail`, `linella`}, C {`linella`} → one merge of three, `keys` holds both;
  - `skip: ['linella']` → no merge, no rename, one market has the key and the other null;
  - a name row with key null whose computed key is another market's → merged;
  - one market with the names «Lidl» and «Kaufland» → `splits`, no change;
  - a finished state → all four lists except `splits` empty.

- [ ] **Step 2: Run** `npx jest market-names-plan`. Expected: FAIL. Implement `planMarketNames`. Run again. Expected: PASS.

- [ ] **Step 3: Write the failing int tests** in `market-names-rebuild.int-spec.ts`, always with `householdIds` of the spec's own households:

| Test | Assertion |
|---|---|
| `changes nothing without apply` | the plan lists the merge; `markets`, `market_names` and `bills` rows are equal before and after |
| `merges duplicates` | confirmed, draft and deleted bills point at the keeper; empty raw is the loser's name, filled raw stays; losers have `deleted_at`; both names lead to the keeper with the key; `source` of new rows is `backfill` |
| `merges duplicates used before the first run` | insert both markets, `findOrCreate('Linella 222')`, `findOrCreate('Linella')`, then apply → one market |
| `keeps the branch of a renamed market` | single «Linella 222»: renamed to «Linella», its bill with an empty raw gets «Linella 222», a filled raw stays |
| `does nothing the second time` | plan lists empty, rows unchanged |
| `follows changed rules` | a row with an outdated `key` gets the computed one |
| `drops names of deleted markets` | rows left on a deleted market are gone after apply |
| `leaves a skipped key` | both markets live |
| `keeps households apart` | equal names in two households are not merged; a deleted household is not touched |
| `retries a deadlock` | another connection locks a loser's bill, then asks for the names lock while the command holds it; both finish and the merge is done |
| `goes on after an error` | one household's transaction fails (a trigger created in the test raises for its id, dropped in `finally`): its result has `error`, the other household is merged |

- [ ] **Step 4: Implement `rebuildMarketNames`.** Live households with a live market, in id order, one transaction and a fresh fork each. With `apply`: lock the names, `SELECT … FOR UPDATE` the household's live markets, load, plan, then write: bills, names, soft delete of losers, renames with their bills' empty raw names, removal of name rows of deleted markets. SQLSTATE `40P01` repeats the household, at most 3 times; any other error goes into `error` and the run continues. Without `apply`: load and plan only.

- [ ] **Step 5: Run** `node with-env.mjs npm run test:e2e -- market-names-rebuild`. Expected: PASS.

- [ ] **Step 6: Write the CLI.** `src/cli/market-names.ts`: `parseArgs` from `node:util` with `apply` (boolean) and `skip` (string, multiple); an unknown flag prints the usage and exits 1. It opens `MikroORM.init(createMikroOrmConfig())`, prints the result per household (merges with bill counts, renames, splits, number of names) and a last line saying whether anything was written, closes the connection, exits 1 when a household has `error`. Script: `"markets:names": "node dist/cli/market-names.js"`; `knip.json` entry `src/cli/*.ts`.

- [ ] **Step 7: Try it for real** on this copy's database:

```bash
npm run build
node with-env.mjs npm run migration:up
node with-env.mjs npm run markets:names
node with-env.mjs npm run markets:names -- --nope; echo $?
```

Expected: the third prints that nothing was written; the last prints the usage and `1`.

- [ ] **Step 8: README.** In the data model section: `MarketName`, the lookup order, `market_name_raw`; add market names to what a budget copy takes. Next to «Database Migrations»: the command, `--apply`, `--skip`, and the order: deploy → `npm run markets:names` in the container → check the list → `--apply`; run it again after changing `merchant-name.ts` or `merchant-networks.ts`; a merge cannot be undone.

- [ ] **Step 9: Commit** `feat(market): a command that merges duplicate markets (HAN-74)`

---

### Task 6: Final checks

- [ ] **Step 1:** `npm run verify`. Expected: exit 0.
- [ ] **Step 2:** `node with-env.mjs npm run test:e2e`. Expected: all suites PASS.
- [ ] **Step 3:** Repeat step 4 of Task 1 on a new scratch database. Expected: exit 0, no drift.
- [ ] **Step 4:** Check the spec's «Тесты» and «Критерии готовности» line by line against the tests; add what is missing and commit.
