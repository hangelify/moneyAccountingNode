# HAN-297 Similar Shops Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task, test-driven. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The preview of a bank statement lists its unknown shops with up to 3 similar shops of the budget, and confirming records the bank's names for the shops the user chose; the list of a budget's shops returns the category each remembers.

**Architecture:** A pure function in the market module ranks markets by trigrams through an in-memory index; `MarketService` reads the names with one query. The preview groups its unknown shops and adds the candidates. Confirming checks `shops` under the lock of the household's names and records the chosen names in one batch before `BankBillService.create` looks shops and categories up, so that service does not change.

**Tech Stack:** NestJS 12, MikroORM 7, PostgreSQL 16, class-validator, Jest.

**Spec:** `docs/superpowers/specs/2026-12-31-han-297-similar-shops-design.md`.

## Global Constraints

- Nothing is installed in the database: no extension, no migration, no entity change. No AI call; the categorize request stays as it is.
- Cyrillic is never matched with Latin: no transliteration.
- Dice over trigrams, threshold `0.5` inclusive, at most 3 candidates. A name with fewer than 4 letters left after the generic words is neither matched nor suggested.
- Nothing is preselected or merged by the server.
- Preview: at most one extra query whatever the number of shops, none without unknown shops. Confirm records the chosen names in one statement.
- `market_id` may be any live shop of the household. A name that leads to another live shop is never moved.
- The bank's text may name a person: it never gets into an error or a log.
- No `eslint-disable`, `@ts-ignore`, `as any`; no change to lint, arch, jscpd, knip, Squawk or tsconfig settings or baselines. Another module is imported only through its `index.ts`.
- **Checks to run:** `npm run type-check`, `npx eslint --max-warnings 0 <changed files>`, and the tests of what changed, by path (e2e files included). Never the whole `npm run verify`, a full unit or e2e suite, or `npm run build`: GitHub CI runs them.
- Commits carry the configured git identity only: no `Co-Authored-By`, no «Generated with», no mention of Claude or AI authorship. Do not push.
- The list of markets only gains `category`; `POST /markets`, `GET /markets/:id` and `PUT /markets/:id` answer as before.

## Test Environment

Node 24 (`nvm use 24`), then `npm ci` if there is no `node_modules`. Port 5432 belongs to another project: never stop, change or connect to it. Start an own server:

```bash
docker run -d --rm --name han297_postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55497:5432 postgres:16-alpine
```

Below, `E2E` stands for this prefix, always followed by file paths. It runs `*.int-spec.ts` files too:

```bash
DB_HOST=127.0.0.1 DB_PORT=55497 DB_USER=postgres DB_PASSWORD=postgres E2E_DB_NAME=accounting_han297_e2e E2E_REDIS_DB=14 npm run test:e2e --
```

`UNIT` stands for `npm test --`. When finished: `docker stop han297_postgres`, and no other container.

## Review Focus

1. **Another statement or a receipt created the shop between the preview and confirming:** 400 for that entry, nothing written, no name moved. Pinned in Task 5.
2. **The chosen shop is deleted while the import is being confirmed:** confirming waits, then 400. Pinned in Task 5.
3. **Some branches of the chosen shop are skipped, or all of them:** the shop is remembered by the others; with all skipped nothing is remembered. Pinned in Task 5.
4. **A name without letters or words (`***`, `24`), or of generic words only (`MARKET 24`):** listed, no candidates, no crash, can still be linked. Pinned in Tasks 1, 4 and 5.
5. **The request is sent twice, the second time with other choices:** 200, nothing changes. Pinned in Task 5.

---

### Task 1: Ranking

**Files:**
- Create: `src/modules/market/similar-markets.ts`
- Modify: `src/common/utils/merchant-name.ts`
- Test: `src/modules/market/similar-markets.spec.ts` (new), `src/common/utils/merchant-name.spec.ts`

**Interfaces:**
- Consumes: `MarketCategory` from `./market-names`.
- Produces:

```ts
// merchant-name.ts
/** The words of the name's key without the generic ones; none for a text of no words. */
export function distinctiveWords(raw: string): string[]

// similar-markets.ts
export interface NamedMarket {
  market_id: string;
  /** The market's own name. */
  name: string;
  /** The names recorded for it. */
  names: string[];
  category: MarketCategory | null;
}
export interface SimilarMarket {
  market_id: string;
  name: string;
  /** 0.5 to 1, rounded to hundredths. */
  score: number;
  category: MarketCategory | null;
}
/** Up to 3 markets for each of `wanted`, best first; a name with none is absent. */
export function rankSimilar(wanted: string[], markets: NamedMarket[]): Map<string, SimilarMarket[]>
```

- [ ] **Step 1: Write the failing tests of `distinctiveWords`:** `FARMACIA SALUT 5` → `['salut']`; `Аптека Семейная` → `['семеиная']` (the key folds `й`); `MARKET 24` → `['24']`; `***` → `[]`.
- [ ] **Step 2: Write the failing tests of `rankSimilar`.** `score(a, b)` ranks `a` against one market named `b` and gives its score, or `undefined`.

| Test | Assertion |
|---|---|
| `scores a likely name` (`it.each`) | `LINELA`/`Linella` 0.8; `ANDY'S PIZZA CENTRU`/`Andys Pizza` 0.63; `ПЯТЕРОЧКА`/`Пятёрочка Центр` 0.77; `MCDONALD`/`McDonalds` 0.84; `BOMBA`/`Bomba Electronics` 0.5 |
| `leaves out an unlikely one` (`it.each`) | `FARMACIA FELICIA`/`FARMACIA FAMILIEI` and the reverse; `NEA ODOS`/`Olympia Odos`; `ZOO FAMI`/`Farmacia Familiei`; `АПТЕКА ФЕЛИЦИЯ`/`Аптека Семейная` |
| `does not match Cyrillic with Latin` | `ПЯТЕРОЧКА`/`Pyaterochka` undefined |
| `needs four letters` | `KFS`/`KFC`, `CAFE ABC`/`Abc Bar`, `F128`/`F129`, `MARKET 24`/`Market 24`, `***`/`***` undefined |
| `puts the best first, three at most` | `LINELA` against `Linella`, `Linela Grup`, `Linela`, `Linelo`: 3, scores descending, `Linela` first with 1 |
| `settles a tie by name, then id` | two markets `Continental` with ids `b`, `a` and one `Bar Continental`, all 1: `Bar Continental`, `a`, `b` |
| `takes the best of a market's names` | market `Casa`, names `['LINELLA 222', 'XYZW']`, wanted `LINELA`: one candidate, `name: 'Casa'`, 0.8 |
| `passes the category on` | the market's `category` as given |

- [ ] **Step 3: Run them.** `UNIT similar-markets merchant-name`. Expected: FAIL.
- [ ] **Step 4: Implement.** Pad each word as `'  ' + word + ' '`; a name's trigrams are the set over its words. Build one `Map<trigram, name index[]>` over all names of all markets, count common trigrams per wanted name, and keep the best score of each market. Compare and sort by the unrounded score. Letters are counted with `\p{L}`.
- [ ] **Step 5: Check.** The command of step 3, type-check, ESLint on the changed files. Expected: PASS.
- [ ] **Step 6: Commit** `feat(market): rank a household's shops by similarity of names (HAN-297)`

---

### Task 2: Reading and recording names

**Files:**
- Modify: `src/modules/market/market-names.ts`, `src/modules/market/market.service.ts`
- Test: `src/modules/market/market-names.int-spec.ts`

**Interfaces:**
- Consumes: `rankSimilar`, `NamedMarket`, `SimilarMarket`.
- Produces:

```ts
// market-names.ts
/** Every live market with its names and the category it remembers. One query. */
export async function listNamedMarkets(em: EntityManager, householdId: string): Promise<NamedMarket[]>
export interface NameLink { marketId: string; name: string }
/** `recordName` for many, in one statement. Names of one key must go to one market. */
export async function recordNames(
  tx: EntityManager,
  args: { householdId: string; links: NameLink[]; source: MarketNameSource },
): Promise<void>

// MarketService
/** Up to 3 live markets similar to each name, best first; one query, none for no names. */
findSimilar(householdId: string, names: string[], em?: EntityManager): Promise<Map<string, SimilarMarket[]>>
/** Holds the household's names until `em`'s transaction ends: what `findByNames` finds in it stays true. */
lockNames(em: EntityManager, householdId: string): Promise<void>
/** Records the bank's names for these markets; needs `lockNames` and live markets. */
linkNames(em: EntityManager, householdId: string, links: NameLink[]): Promise<void>
```

- [ ] **Step 1: Write the failing tests**, in `describe('similar shops (HAN-297)')`:

| Test | Assertion |
|---|---|
| `finds similar markets with their categories` | `Linella` with a live category and sub-category, wanted `LINELA`: `score: 0.8`, both ids, `source: 'user'`; after the category is deleted, `category: null` |
| `finds a market by a recorded name` | market `Casa` with the name `LINELLA 222`; one without any recorded name is found by its own |
| `leaves out deleted markets and other households` | an empty map |
| `asks once for any number of names` | the spy of `finds any number of names with one query`: 20 names, 1 call; `[]`, 0 calls |
| `links names in one statement` | 20 names to 2 markets: 1 call; `namesOf` has them with their keys and `bank` |
| `recognises a linked name and its branches` | link `MAGAZIN CENTRU VECHI 5` to `Linella`: `findByNames` leads it and `MAGAZIN CENTRU VECHI 7` to Linella |
| `links two spellings of one name` | `Abcd` and `ABCD` in one call: one row, no error |
| `never moves a name of a live market` | the name stays with its market |
| `takes over a name of a deleted market` | it leads to the new one |
| `leaves a taken key out` | another live market has the key: `key` is null |
| `links nothing` | `[]`: 0 calls |

- [ ] **Step 2: Run them.** `E2E src/modules/market/market-names.int-spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `recordNames` takes the SQL of `recordName` over `jsonb_to_recordset`, with `distinct on (lower(name))` as one statement cannot update a row twice; `recordName` calls it with one link. The category's JSON and joins are shared with `LOOKUP` as constants, not copied. `linkNames` uses `MarketNameSource.BANK`.
- [ ] **Step 4: Check.** `E2E src/modules/market/market-names.int-spec.ts src/modules/market/market-names-rebuild.int-spec.ts src/modules/market/market-category.int-spec.ts`; `UNIT src/modules/market`; type-check; ESLint on the changed files. Expected: PASS.
- [ ] **Step 5: Commit** `feat(market): find similar shops and link bank names in one query each (HAN-297)`

---

### Task 3: The category in the list of markets

**Files:**
- Create: `src/modules/market/dto/market-category.dto.ts`, `src/modules/market/dto/market-list-item.dto.ts`
- Modify: `src/modules/market/market-names.ts`, `src/modules/market/market.service.ts`, `src/modules/market/market.controller.ts`, `src/modules/market/decorators/api-responses.decorator.ts` (the list only), `README.md`
- Test: `src/modules/market/market-category.int-spec.ts`, `src/modules/market/market.service.spec.ts`, `test/markets.e2e-spec.ts` (new)

**Interfaces:**
- Consumes: the category's JSON and joins shared in Task 2.
- Produces:

```ts
// market-category.dto.ts: the shape of PreviewCategoryDto
export class MarketCategoryDto {
  category_id!: string;
  sub_category_id!: string | null;
  source!: MarketCategorySource;
  confidence!: null;   // always: the shop remembers it
}
// market-list-item.dto.ts
export class MarketListItemDto extends MarketResponseDto { category!: MarketCategoryDto | null }

// market-names.ts
/** The category each live market remembers, by the market's id; absent without one that acts. One query. */
export async function marketCategories(em: EntityManager, householdId: string): Promise<Map<string, MarketCategory>>

// MarketService
listMarkets(householdId: string): Promise<MarketListItemDto[]>
```

- [ ] **Step 1: Write the failing int tests**, in `describe('the list of markets (HAN-297)')` of `market-category.int-spec.ts`:

| Test | Assertion |
|---|---|
| `gives the category each market remembers` | Linella with Food and Shop by the user, another market with Fun by the AI, a third without: both ids, `source`, `confidence: null`; `sub_category_id: null` for Fun; `category: null` for the third |
| `leaves out a deleted category` | Food deleted: `category: null` |
| `keeps the category when its sub-category is gone` | Shop deleted, and in a second case moved to Fun: Food, `sub_category_id: null` |
| `asks as often for any number of markets` | spy of the connection's `execute`: equal for 1 and 20 markets |
| `leaves other answers as they were` | `getMarket` and `updateMarket` of Linella have no `category` property |

- [ ] **Step 2: Write the failing e2e tests.** Data through `BankImportsClient.insert`.

| Test | Assertion |
|---|---|
| `lists markets with their categories` | `GET /households/:hid/markets`: the category of one, `null` for the other; `id`, `name`, `created_at` and `bill_count` are there as before |
| `documents the category of the list only` | Swagger: the list's items are `MarketListItemDto` with `category` nullable; the 200 of `GET :id` and `PUT :id` and the 201 of `POST` are `MarketResponseDto` without it |

- [ ] **Step 3: Run them.** `E2E src/modules/market/market-category.int-spec.ts test/markets.e2e-spec.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** `listMarkets` reads the categories with one query after the counts, and none when there is no market; the order and `bill_count` do not change. `README.md`: one sentence next to what it says about the category a shop remembers.
- [ ] **Step 5: Check.** The command of step 3, `UNIT market.service`, `E2E src/modules/market/market-names.int-spec.ts src/modules/bill/bill-duplicates.int-spec.ts test/household-isolation.e2e-spec.ts`, type-check, ESLint on the changed files. Expected: PASS.
- [ ] **Step 6: Commit** `feat(market): return the remembered category in the list of shops (HAN-297)`

---

### Task 4: Unknown shops in the preview

**Files:**
- Create: `src/modules/bank-import/unknown-shops.ts`
- Modify: `src/modules/bank-import/bank-import-preview.service.ts`, `src/modules/bank-import/dto/bank-import-preview.dto.ts`, `src/modules/market/index.ts` (`MarketCategoryDto`)
- Test: `src/modules/bank-import/unknown-shops.spec.ts` (new), `test/bank-import-preview.e2e-spec.ts`

**Interfaces:**
- Consumes: `KnownShops`, `MarketService.findSimilar`, `MarketCategoryDto`.
- Produces:

```ts
// unknown-shops.ts
export interface UnknownShop {
  /** The cleaned name, else the bank's text: `merchant` of its rows. */
  name: string;
  /** The bank's text of its first row. */
  text: string;
  rowIds: string[];
}
/** The shops of the expenses whose text leads to no market, in the order of `rows`; one for all texts of a key. */
export function unknownShops(rows: BankTransaction[], shops: KnownShops): UnknownShop[]

// bank-import-preview.dto.ts
export class SimilarShopDto { market_id!: string; name!: string; score!: number; category!: MarketCategoryDto | null }
export class UnknownShopDto { name!: string; row_ids!: string[]; similar!: SimilarShopDto[] }
// BankImportPreviewDto
unknown_shops!: UnknownShopDto[];
```

- [ ] **Step 1: Write the failing unit tests.** Rows as in `shop-categories.spec.ts`.

| Test | Rows | Assertion |
|---|---|---|
| `lists a shop once for its branches` | `LINELLA 222`, `NEA ODOS AE`, `LINELLA 35` | Linella with two ids, then Nea Odos |
| `leaves out a known shop` | in `shops`, with and without a category | `[]` |
| `leaves out what is not a purchase` | a transfer, an income | `[]` |
| `keeps rows of any status` | only `already_imported` | listed |
| `takes a text of no words as it is` | `***` twice, `**` | two shops, `***` with two ids |
| `leaves out a blank text` | `'  '` | `[]` |

- [ ] **Step 2: Write the failing e2e tests**, in `describe('unknown shops (HAN-297)')`:

| Test | Assertion |
|---|---|
| `offers similar shops, best first` | markets `Linela Grup`, `Linella` (with a category) and `Zara`; row `LINELA 5`: one shop, `name: 'Linela'`, `row_ids` of the row; `similar` is Linella 0.8 with `category.confidence: null`, then `Linela Grup` 0.74 with `category: null`; the row itself still has `merchant: 'Linela'` and `category: null` |
| `lists a shop without candidates` | `similar: []` |
| `is empty when every shop is known` | `unknown_shops: []` |
| `reads with the same number of queries` | `jest.spyOn` of the connection's `execute` during `GET preview`, after one request to warm up: equal for 1 and 20 unknown shops, and at most one more than for a known one |

- [ ] **Step 3: Run them.** `UNIT unknown-shops`; `E2E test/bank-import-preview.e2e-spec.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** Group by `normalizeMerchant(raw)?.key`, else by the lower-cased text, the two kept apart. The service passes the shops' `text` to `findSimilar`. Swagger: nothing is preselected, `score` from 0.5 to 1, the list also holds shops without candidates.
- [ ] **Step 5: Check.** The commands of step 3, `UNIT bank-import-preview shop-categories`, `E2E test/bank-import-upload.e2e-spec.ts test/bank-import-categorize.e2e-spec.ts src/modules/bank-import/bank-import-categorize.int-spec.ts src/modules/bank-import/bank-import-upload.int-spec.ts`, type-check, ESLint on the changed files. Expected: PASS.
- [ ] **Step 6: Commit** `feat(bank-import): list unknown shops with similar ones in the preview (HAN-297)`

---

### Task 5: The choice at confirmation

**Files:**
- Create: `src/modules/bank-import/shop-choices.ts`
- Modify: `src/modules/bank-import/dto/confirm-bank-import.dto.ts`, `src/modules/bank-import/bank-import-confirm.service.ts`, `src/modules/bank-import/bank-import.controller.ts`
- Test: `src/modules/bank-import/shop-choices.spec.ts` (new), `src/modules/bank-import/dto/confirm-bank-import.dto.spec.ts`, `src/modules/bank-import/bank-import-confirm.int-spec.ts`; `src/modules/bank-import/bank-import-categorize.int-spec.ts` (constructor only)

**Interfaces:**
- Consumes: `unknownShops`, `MarketService.lockNames`, `findByNames`, `holdLive`, `linkNames`.
- Produces:

```ts
// confirm-bank-import.dto.ts
export class ImportShopDto { transaction_id!: string; market_id!: string }   // both UUIDs
// ConfirmBankImportDto; null is no list, at most 5000
shops?: ImportShopDto[] | null;

// shop-choices.ts
export interface ShopChoices {
  /** The names to record; none for a shop that gets no bill. */
  links: { marketId: string; name: string }[];
  /** `field` is `shops.transaction_id` or `shops.market_id`, `index` the place in `choices`. */
  errors: ManualBatchRowErrorDto[];
}
export function planShopChoices(args: {
  rows: BankTransaction[];
  /** What every purchase text of `rows` leads to now. */
  shops: KnownShops;
  /** Which of the chosen markets are live. */
  live: Set<string>;
  /** Ids of the rows that become bills. */
  billed: Set<string>;
  choices: ImportShopDto[];
}): ShopChoices

// BankImportConfirmService: a fourth constructor parameter `markets: MarketService`; `shops` in Confirmation
```

- [ ] **Step 1: Write the failing DTO tests.** Accepted: no `shops`, `null`, `[]`, 5000 entries. Refused: 5001 (`shops.arrayMaxSize`), a bad `transaction_id` or `market_id` (`shops.0.….isUuid`), an unknown field (`shops.0.name.whitelistValidation`).
- [ ] **Step 2: Write the failing unit tests of `planShopChoices`.** Rows `LINELLA 222`, `LINELLA 35`, `NEA ODOS AE`, a transfer; `m1`, `m2` live.

| Test | Assertion |
|---|---|
| `links every billed text of the shop` | an entry on `LINELLA 35`, all billed: both texts to `m1` |
| `leaves out a text that gets no bill` | only `LINELLA 35` billed: that text alone |
| `links nothing for a shop without bills` | no links, no errors |
| `takes one market for two shops` | both to `m1` |
| `links a text of no words` | `***` to `m1` |
| `accepts a name that leads to the chosen market` | no links, no errors |
| `refuses` (`it.each`), field `shops.transaction_id` | an unknown id; the transfer; a blank purchase; the second entry of `LINELLA`, also through the other branch; a text that leads to `m2` when `m1` is chosen |
| `refuses a market that is not live` | `shops.market_id`, also when the shop has no bills |
| `reports every bad entry` | errors in the order of `choices`; no message holds a bank text |

- [ ] **Step 3: Write the failing int tests**, in `describe('chosen shops (HAN-297)')`. Market `Casa`, purchases of `NEA ODOS AE`; `rules()` moves out of the HAN-79 block.

| Test | Assertion |
|---|---|
| `puts the bills in the chosen shop` | two rows, one entry: both bills have the market `Casa`, no other market exists, the name is recorded with `bank` |
| `recognises the shop in the next statement` | then a statement of `NEA ODOS 7` without `shops`: the same market |
| `gives the category of the chosen shop` | rule Food (`user`), suggestion Home on both rows, one row with a hand-made Home and `remember_category: false`: Food and Home; the rule stays Food |
| `keeps the suggestion for a shop without a category` | the line has it, `Casa` remembers it with `ai` |
| `leaves a refused category out` | `no_category: true`: the line has none, the rule stays |
| `remembers nothing when every row is skipped` | the import is confirmed, no name recorded |
| `creates a shop without a choice` | `Nea Odos`, as today |
| `takes a shop that was not suggested` | `Casa` scores 0 against `NEA ODOS AE` |
| `writes nothing for a bad choice` (`it.each`) | a market of another household, a deleted one, a random id: 400, `errors` as above, `everything()` unchanged |
| `refuses a name another statement brought` | another import of `NEA ODOS 7`, for another amount, is confirmed first: 400 `shops.transaction_id`, `everything()` unchanged |
| `reports decisions and shops together` | a bad `category_id` in `decisions` and a bad market: both, the decision first |
| `waits for a delete of the chosen shop` | `inTheWayOf` a transaction that takes the names lock and sets `deleted_at`: 400 `shops.market_id` |
| `ignores the choices of a repeat` | confirmed, then again with another market: the same answer, `everything()` unchanged |
| `records any number of names at once` | spy of `MarketService.linkNames`: one call for 3 shops; without `shops`: neither it nor `lockNames` is called |

- [ ] **Step 4: Run them.** `UNIT shop-choices confirm-bank-import.dto`; `E2E src/modules/bank-import/bank-import-confirm.int-spec.ts`. Expected: FAIL.
- [ ] **Step 5: Implement.** In `apply`, after `bills.check` (the categories and groups stay locked before the names) and only with choices: `lockNames`; `findByNames` for the purchase texts in the same transaction; `holdLive` for the chosen ids; `planShopChoices`. The errors of `decisions`, sorted, then those of `shops`; any of them → `rejectRows`. Then `linkNames`, then `bills.create`, which stays as it is. For the second-entry check a known text counts as its market, an unknown one as its shop of `unknownShops`.
- [ ] **Step 6: Check.** The commands of step 4, `UNIT confirm-plan unknown-shops`, `E2E src/modules/bank-import/bank-import-categorize.int-spec.ts src/modules/bill/bank-bill.int-spec.ts`, type-check, ESLint on the changed files. Expected: PASS.
- [ ] **Step 7: Commit** `feat(bank-import): remember the shop chosen for an unknown name (HAN-297)`

---

### Task 6: Over HTTP and docs

**Files:**
- Modify: `src/modules/bank-import/bank-import.controller.ts`, `src/modules/bank-import/decorators/api-responses.decorator.ts`, `README.md`
- Test: `test/bank-import-confirm.e2e-spec.ts`

**Interfaces:**
- Consumes: everything above. Produces no new names.

- [ ] **Step 1: Write the e2e tests.** The local `confirm` helper takes `shops` in its options.

| Test | Assertion |
|---|---|
| `remembers a chosen shop for the next statement (HAN-297)` | market `Linella`; a statement with `LINELA 5`: the preview offers it; confirm with `similar[0].market_id` is 200; a second statement with `LINELA 9`: `unknown_shops: []`, `merchant: 'Linella'`; the household has one market |
| `keeps two pharmacies apart (HAN-297)` | market `Farmacia Familiei`, row `FARMACIA FELICIA 3`: `similar: []`; confirm without `shops`: two markets |
| `refuses a shop of another household (HAN-297)` | 400, `errors: [{ index: 0, field: 'shops.market_id' }]`, the import is still `pending` |
| `refuses a malformed choice (HAN-297)` | `market_id: 'x'`: 400, `message` is a list |
| `documents the choice (HAN-297)` | the Swagger schemas have `ConfirmBankImportDto.shops` (not required) and `BankImportPreviewDto.unknown_shops` |

- [ ] **Step 2: Run them.** `E2E test/bank-import-confirm.e2e-spec.ts`. Expected: only `documents the choice` may fail, if Tasks 4 and 5 left a property undocumented. Any other failure is a bug of an earlier task: fix it there, with a test at that level.
- [ ] **Step 3: Document.** Swagger of confirm: the operation says what `shops` does; the 400 says that `errors` names an entry of `shops` by `shops.transaction_id` or `shops.market_id` and its `index` there. `README.md`: a paragraph after `unasked_shops` about `unknown_shops` (what counts as unknown, how names are compared, 0.5, 3, four letters, one script); in the paragraphs about confirming, `shops`: one entry per shop, any live shop of the budget, the category, nothing remembered when no row becomes a bill, the errors, that a name is not moved.
- [ ] **Step 4: Check.** The command of step 2, `E2E test/bank-import-preview.e2e-spec.ts`, type-check, ESLint on every changed file. Expected: PASS.
- [ ] **Step 5: Commit** `docs(bank-import): describe similar shops and their choice (HAN-297)`, then `docker stop han297_postgres`.
