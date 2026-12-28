# HAN-73 Market Category Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A market remembers the category of its bank expenses, so the user picks it once for all names of that market.

**Architecture:** Four nullable columns on `markets` hold the rule. The name lookup of the `market` module answers it, and one conditional `UPDATE` writes it. `PUT /bills/:id` writes it on an explicit flag; `markets:names` and the budget copy carry it over.

**Tech Stack:** NestJS, MikroORM 7 (legacy decorators), PostgreSQL 16, Jest.

**Spec:** `docs/superpowers/specs/2026-12-28-han-73-market-category-design.md`

## Global Constraints

- Columns: `category_id`, `sub_category_id`, `category_source` (`user` | `ai`), `category_set_at`. No table `merchant_rules`, no `raw_exact`, no backfill.
- A rule whose category is deleted does not act. When only the sub-category is deleted, or belongs to another category, the category acts without it.
- `ai` never replaces an acting `user` rule. `user` replaces any rule.
- Without `remember_category: true` no rule changes. Past bills never change.
- No new endpoint; market responses do not show the rule. No import code (HAN-78, HAN-79, HAN-81).
- `MarketService`'s constructor stays `(marketRepository, em)`: many specs build it by hand.
- Migrations follow README «Rules for new migrations». Never edit an older migration, nor the snapshot by hand.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, jscpd, knip, Squawk or tsconfig settings or baselines. Functions stay within 60 lines.
- This checkout is a parallel copy: Node 24 (`nvm use 24`), and every database command goes through `node with-env.mjs`. Never `docker compose`, never the database `accounting`, never `migration:fresh`.
- End every commit message with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. **A refused flag after other edits were applied:** the bill keeps its old amount, market and category. Pinned in Task 4.
2. **The bill's sub-category was deleted since, and only the flag is sent:** the category is remembered without it. Pinned in Tasks 2 and 4.
3. **The user picks a category while the AI result is being written:** the user's choice stays. Pinned in Task 2.
4. **The flag comes with a shop that does not exist yet (`new_market`):** the new market gets the rule, the old one keeps its own. Pinned in Task 4.
5. **A household row with rules is deleted for good:** the cascade is not stopped by the foreign keys to categories. Pinned in Task 1.

---

### Task 1: Columns and the budget copy

The copy is in this task because its spec compares the columns with the schema and fails without it.

**Files:**
- Create: `src/types/market-category-source.enum.ts`, `src/migrations/Migration20261228130000_AddMarketCategory.ts`, `src/migrations/Migration20261228130001_ValidateMarketCategory.ts`
- Modify: `src/entities/market.entity.ts`, `src/migrations/.snapshot-accounting.json` (generated), `src/modules/household/household-copy.ts`, `src/modules/household/household-copy-columns.ts`
- Test: `test/market-category-schema.int-spec.ts`, `src/modules/household/household-copy.int-spec.ts`

**Interfaces:**
- Produces: `enum MarketCategorySource { USER = 'user', AI = 'ai' }`; on `Market`: `category?: Rel<Category> | null`, `sub_category?: Rel<SubCategory> | null`, `category_source?: MarketCategorySource | null`, `category_set_at?: Date | null`.

- [ ] **Step 1: Write the failing schema test**, modelled on `test/market-names-schema.int-spec.ts` (each test in a rolled back transaction):

| Test | Assertion |
|---|---|
| `takes a market without a category` | all four columns null: accepted |
| `takes a category with and without a sub-category` | both accepted |
| `refuses half a rule` | `category_id` alone, and `category_source` + `category_set_at` alone → `23514`, `markets_category_check` |
| `refuses a sub-category without a category` | → `23514`, `markets_category_check` |
| `deletes a household with rules` | `delete from households` succeeds; its markets and categories are gone |
| `runs down and up` | after `down` of both migrations the columns are gone, after `up` they are back |

- [ ] **Step 2: Write the failing copy test** `copies the category of a market (HAN-73)` in `household-copy.int-spec.ts`, beside `copies the names of markets (HAN-74)`: a market with a category, a sub-category, source `user` and a fixed `category_set_at`; a second one whose category is deleted. In the copy the source and the time are equal, both ids differ from the source's, and the categories they name belong to the copy and have the same names. The source rows are unchanged.

- [ ] **Step 3: Run them**

Run: `node with-env.mjs npm run test:e2e -- market-category-schema household-copy`
Expected: FAIL, column `category_id` of `markets` does not exist.

- [ ] **Step 4: Write the entity and the migrations.** The first migration, with the timeouts of the README, adds the type, the columns and the constraints `not valid`; the second validates the three constraints, as `Migration20261224150001` does. `down` of the first drops the constraints, the columns and the type.

```sql
create type "market_category_source" as enum ('user', 'ai');
alter table "markets"
  add column "category_id" uuid null,
  add column "sub_category_id" uuid null,
  add column "category_source" "market_category_source" null,
  add column "category_set_at" timestamptz null;
alter table "markets" add constraint "markets_category_id_fkey"
  foreign key ("category_id") references "categories" ("id")
  on update no action on delete no action not valid;
alter table "markets" add constraint "markets_sub_category_id_fkey"
  foreign key ("sub_category_id") references "sub_categories" ("id")
  on update no action on delete no action not valid;
alter table "markets" add constraint "markets_category_check" check (
  (category_id is null) = (category_source is null)
  and (category_id is null) = (category_set_at is null)
  and (sub_category_id is null or category_id is not null)
) not valid;
```

The entity comment says that the rule may name a deleted category and that `market-category.ts` decides whether it acts. No index on the two columns: nothing looks markets up by category, and categories are only soft deleted.

- [ ] **Step 5: Copy the columns.** Add the four to `COPIED_COLUMNS.markets`. In `TABLE_COPIES.markets` left join `map_categories` and `map_sub_categories`, and remap `category_id` and `sub_category_id` to their `new_id`.

- [ ] **Step 6: Generate the snapshot and check the migrations on a scratch database.** Take the snapshot from `migration:create` there, then delete the generated migration file.

```bash
node with-env.mjs sh -c 'docker exec keyword_suggestion_postgres createdb -U "$DB_USER" accounting_han73'
DB_NAME=accounting_han73 node with-env.mjs npm run migration:up
DB_NAME=accounting_han73 node with-env.mjs npm run migration:check
DB_NAME=accounting_han73 node with-env.mjs npm run migration:drift
MIGRATIONS_BASE=origin/dev node with-env.mjs npm run migrations:lint
node with-env.mjs sh -c 'docker exec keyword_suggestion_postgres dropdb -U "$DB_USER" accounting_han73'
```

`with-env.mjs` keeps a `DB_NAME` that is already set. Expected: every command exits 0; drift prints no SQL.

- [ ] **Step 7: Run the tests again** (command of step 3). Expected: PASS.

- [ ] **Step 8: Commit** `feat(market): a market can hold a category (HAN-73)`

---

### Task 2: Reading and writing the rule

**Files:**
- Create: `src/modules/market/market-category.ts`
- Modify: `src/modules/market/market-names.ts` (`lookupMarkets`), `src/modules/market/market.service.ts`, `src/modules/market/index.ts`
- Test: `src/modules/market/market-category.int-spec.ts` (new), `src/modules/market/market-names.int-spec.ts`

**Interfaces:**
- Consumes: `MarketCategorySource` and the columns (Task 1).
- Produces:

```ts
// market-category.ts
/** The acting rule of a market. */
export interface MarketCategory {
  category_id: string;
  sub_category_id: string | null;
  source: MarketCategorySource;
}
export interface MarketCategoryWrite extends MarketCategory {
  householdId: string;
  marketId: string;
}
/** One UPDATE; false when nothing was written. */
export function writeMarketCategory(em: EntityManager, write: MarketCategoryWrite): Promise<boolean>;

// market-names.ts: FoundMarket gains
category: MarketCategory | null;

// MarketService
findByNames(householdId: string, names: string[]): Promise<Map<string, { market_id: string; category: MarketCategory | null }>>;
/** Runs in the caller's transaction. */
rememberCategory(em: EntityManager, write: MarketCategoryWrite): Promise<boolean>;
```

`index.ts` exports the types `MarketCategory` and `MarketCategoryWrite` only if a file outside the module uses them (knip).

- [ ] **Step 1: Write the failing tests** in `market-category.int-spec.ts`, with setup as in `market-names.int-spec.ts` plus categories «Food» (sub-categories «Shop», «Cafe») and «Fun», and a category of the other household:

| Test | Assertion |
|---|---|
| `answers one rule for all names of a market` | «Linella» with rule Food/Shop: `findByNames(['LINELLA 222', 'MAIB LINELLA NR35', 'LIDL 1'])`, where Lidl exists without a rule → the first two have `{ category_id, sub_category_id, source: 'user' }`, Lidl has `category: null` |
| `replaces a rule` | `user` Food/Shop, then `user` Fun with sub-category null → Fun, `sub_category_id` null, `category_set_at` later than before |
| `keeps the user's rule from the AI` | `user`, then `ai` → `false`, rule unchanged |
| `lets the AI replace its own rule` | `ai`, then `ai` → `true`, the second rule |
| `lets the user replace the AI's rule` | → `true`, source `user` |
| `ignores a deleted category` | rule `user` Food, Food soft deleted → `category: null`; `ai` Fun then returns `true` |
| `keeps the category when its sub-category is deleted` | Shop soft deleted → `{ Food, null }`; an `ai` write returns `false` |
| `leaves a deleted sub-category out` | write Food with the deleted Shop → `true`, stored `sub_category_id` null |
| `leaves out a sub-category of another category` | write Fun with Cafe → `true`, stored `sub_category_id` null |
| `writes nothing outside the household` | the other household's market, and the other household's category → `false`, nothing changed |
| `writes nothing to a deleted market` or `with a deleted category` | → `false` |
| `forgets the rule with the market` | rule on «Linella», `softDeleteMarket`, `findOrCreate('Linella')` → new market, `category: null` |
| `keeps a choice the user makes meanwhile` | transaction A writes `user` and stays open; B writes `ai` and waits; commit A → B returns `false`, the rule is the user's |

- [ ] **Step 2: Adapt the two `findByNames` tests** in `market-names.int-spec.ts` to the new values (`{ market_id, category: null }`). `finds any number of names with one query` still expects exactly one `execute`.

- [ ] **Step 3: Run them**

Run: `node with-env.mjs npm run test:e2e -- market-category market-names`
Expected: FAIL, `rememberCategory` is not a function.

- [ ] **Step 4: Implement `writeMarketCategory`** as one `UPDATE … RETURNING id`. Its `where` requires a live market of the household and a live category of the household; for `ai` also `category_id is null`, or `category_source = 'ai'`, or no live category behind the current `category_id`. `sub_category_id` is a sub-select of the live sub-category within that category, so it becomes null otherwise. `category_set_at = now()`; `updated_at` stays.

- [ ] **Step 5: Answer the rule from `lookupMarkets`** in the same query: wrap the present select as a CTE and left join the market, its live category, and its live sub-category of that same category. `findOrCreate` ignores the new field.

- [ ] **Step 6: Run the tests again** (command of step 3). Expected: PASS.

- [ ] **Step 7: Commit** `feat(market): look up and remember a market's category (HAN-73)`

---

### Task 3: Merging markets keeps the rule

**Files:**
- Modify: `src/modules/market/market-names-rebuild.ts`, `src/modules/market/market-category.ts`, `README.md` («Market names»)
- Test: `src/modules/market/market-names-rebuild.int-spec.ts`

**Interfaces:**
- Consumes: the columns (Task 1).
- Produces: `mergeMarketCategories(tx: EntityManager, losers: { id: string; keeper: string }[]): Promise<void>` in `market-category.ts`.

- [ ] **Step 1: Write the failing tests.** In each, «Linella» is the keeper and «Linella 222» and «Linella 35» are merged into it with `apply`:

| Test | Assertion on «Linella» |
|---|---|
| `takes the category of a merged market` | only «Linella 222» has a rule → all four columns equal its own |
| `prefers the user's category` | keeper `ai`, newer; «Linella 222» `user`, older → the `user` rule |
| `prefers the newer of two choices` | two `user` rules → the one with the later `category_set_at` |
| `prefers a category that is not deleted` | keeper `user` with a deleted category; «Linella 222» `ai` with a live one → the `ai` rule |
| `keeps its own category` | only the keeper has a rule → unchanged |

Extend `changes nothing without apply` with a rule on a market that would be merged: the columns stay as they were.

- [ ] **Step 2: Run them**

Run: `node with-env.mjs npm run test:e2e -- market-names-rebuild`
Expected: FAIL, the keeper has no category.

- [ ] **Step 3: Implement `mergeMarketCategories`** and call it in `write` before the losers are deleted. One `UPDATE`: per keeper, `distinct on` over the keeper and its losers that have a rule, ordered by live category first, `user` first, then `category_set_at` descending.

- [ ] **Step 4: Run the tests again** (command of step 2). Expected: PASS.

- [ ] **Step 5: README.** In «Market names» add that a merged market's remembered category goes to the one that stays, and which wins when several have one.

- [ ] **Step 6: Commit** `feat(market): merged markets keep their category (HAN-73)`

---

### Task 4: The flag in the bill edit

**Files:**
- Modify: `src/modules/bill/dto/update-bill.dto.ts`, `src/modules/bill/manual-bill-edit.ts`, `src/modules/bill/bill-crud.service.ts` (`updateBill`), `src/modules/bill/dto/api-responses.decorator.ts` (the 400 text of `ApiUpdateBillResponses` also names a category that cannot be remembered)
- Test: `src/modules/bill/manual-bill-edit.int-spec.ts`

**Interfaces:**
- Consumes: `MarketService.rememberCategory(em, write): Promise<boolean>` (Task 2), `MarketCategorySource` (Task 1).
- Produces: `UpdateBillDto.remember_category?: boolean`.

- [ ] **Step 1: Write the failing tests.** Give `makeBill` an optional market; delete the household's markets before its categories in `afterAll`. A helper `ruleOf(marketId)` reads the columns `[category_id, sub_category_id, category_source]`.

Short fields on a bank bill:

| Test | Assertion |
|---|---|
| `edits the only line of a bank bill` | `{ category_id: transport }` on a `BANK` bill → the line is Transport, sub-category null, confidence null |
| `rejects shortcut fields on a bank bill with two lines` | 400, lines unchanged |
| `leaves the line of a bank bill when its total changes` | `{ total_amount: 12 }` → bill 12, line still 10 |

The photo bill test stays as it is. The flag, on a `BANK` bill of «Linella» unless said otherwise:

| Test | Assertion |
|---|---|
| `remembers the new category` | `{ category_id: transport, remember_category: true }` → rule `[transport, null, 'user']` |
| `remembers the category as it is` | `{ remember_category: true }` → `[food, foodSub0, 'user']` |
| `remembers a category sent in items` | `items` with the one line in `foodSub1` and the flag → `[food, foodSub1, 'user']` |
| `remembers nothing without the flag` | flag absent, then `false` → rule stays null |
| `remembers for the market the bill gets` | `new_market: { name: 'Bemol' }` with the flag → Bemol has the rule, Linella has none |
| `remembers the category without a deleted sub-category` | `foodSub1` deleted after the bill was saved in it, only the flag → `[food, null, 'user']` |
| `refuses to remember` (`it.each`) | 400 for: a photo bill; a manual bill; two lines; no market; a deleted market; a line without a category; a line with a deleted category |
| `keeps the bill when it refuses to remember` | `{ total_amount: 99, market_id: null, category_id: transport, remember_category: true }` → 400; amount, market, category and rule are unchanged |

Use categories created for the test wherever one is deleted, so the shared ones stay live.

- [ ] **Step 2: Run them**

Run: `node with-env.mjs npm run test:e2e -- manual-bill-edit`
Expected: FAIL, the bank bill is refused with 400 and the rule is null.

- [ ] **Step 3: Open the short fields to bank bills.** `checkLineShortcut` refuses only `PHOTO` bills; its message and `LINE_SHORTCUT` say «manual or bank bill». Update the file comment. `syncManualTotal` stays manual only.

- [ ] **Step 4: Add `remember_category`** to the DTO: `@IsBoolean() @IsOptional()`, described in Swagger as «Bank bill with one line and a market only: the line's category after this edit becomes the category of the market's future bank expenses.»

- [ ] **Step 5: Write the rule in `updateBill`**, in the transaction, after `em.flush()`, through a private method that keeps `updateBill` within its line limit. It takes the market, the lines and the category **after** the edit, and throws `BadRequestException` with one message for each of: not a bank bill, not one line, no market, no category, and `rememberCategory` returning `false` («The market or the category is deleted»). The throw rolls the edit back.

- [ ] **Step 6: Run the tests again** (command of step 2). Expected: PASS.

- [ ] **Step 7: Run everything**

```bash
npm run verify
node with-env.mjs npm run test:e2e
```

Expected: both green, no new lint suppressions, no knip or jscpd findings.

- [ ] **Step 8: Commit** `feat(bill): remember a bank bill's category for its market (HAN-73)`
