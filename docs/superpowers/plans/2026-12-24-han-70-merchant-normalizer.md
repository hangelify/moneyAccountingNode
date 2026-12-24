# HAN-70 Merchant Name Normalizer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A pure function `normalizeMerchant(raw)` that gives every spelling of a merchant, from a bank or a receipt, one `key` and a readable `display`.

**Architecture:** The name is split into words that keep both the printed text and its folded form (lower case, no diacritics). Small steps then drop words from the start and the end, in the order of the spec. A directory of known networks, kept as data in its own file, short-circuits the general rules.

**Tech Stack:** TypeScript, Jest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-24-han-70-merchant-normalizer-design.md`

## Global Constraints

- Files only in `src/common/utils`: `merchant-name.ts`, `merchant-networks.ts` and `merchant-name.spec.ts`. No database, module, endpoint or caller.
- Steps run in the spec's order: characters, prefixes, site address, networks, numbers, legal forms and places, fallback.
- `key` is lower case without diacritics; `null` only when no words are left after step 1 (`''`, `'  '`, `'***'`).
- No `eslint-disable`, `@ts-ignore`, `as any`, and no change to lint, knip, jscpd or tsconfig settings. Cognitive complexity ≤ 15 and ≤ 60 lines per function.
- Test names come from the maib fixtures, but never a person's name (the December fixture has one).

## Review Focus

1. **A generic word left alone** (`MARKET 24`, `HOTEL CHISINAU`, `NR 10 SELF`) must keep its full text, not merge with every other market. Pinned in Task 1.
2. **Romanian text with diacritics**, comma-below and cedilla (`Ștefan`, `Ştefan`), and Cyrillic must match their other spellings. Pinned in Task 1.
3. **Only a prefix or punctuation** (`MAIB`, `***`) must not crash or give an empty key. Pinned in Task 1.
4. **A wrapped description** (`FAN COURIER\nCHISINAU12`) must read as one name. Pinned in Task 1.
5. **An ordinary word that is also a network** (`LOCAL BAR`, `DM DROGERIE`) must not become that network. Pinned in Task 2.

---

### Task 1: General rules

**Files:**
- Create: `src/common/utils/merchant-name.ts`
- Test: `src/common/utils/merchant-name.spec.ts`

**Interfaces:**
- Produces: `interface MerchantName { key: string; display: string }`; `normalizeMerchant(raw: string): MerchantName | null`.

- [ ] **Step 1: Write the failing tests**

One table `CASES: [raw, key, display][]`, run by `it.each` twice: the result equals `{ key, display }`, and `normalizeMerchant(display)` gives the same `key`.

| raw | key | display |
|---|---|---|
| `CASA CURATA` | `casa curata` | `Casa Curata` |
| `MARKET CASA 2` | `market casa` | `Market Casa` |
| `MARKET CASA 3` | `market casa` | `Market Casa` |
| `MARKET SINCER` | `market sincer` | `Market Sincer` |
| `FARMACIA SALUT SRL` | `farmacia salut` | `Farmacia Salut` |
| `S.A. "SUPRATEN"` | `supraten` | `Supraten` |
| `ICS PREMIER ENERGY\nSRL` | `premier energy` | `Premier Energy` |
| `DENDRARIU IM` | `dendrariu` | `Dendrariu` |
| `NEA ODOS AE` | `nea odos` | `Nea Odos` |
| `SportKultur GmbH` | `sportkultur` | `SportKultur` |
| `MAIB APP SA\nENERGOCOM` | `energocom` | `Energocom` |
| `Energocom` | `energocom` | `Energocom` |
| `MAIB APP MOLDCELL` | `moldcell` | `Moldcell` |
| `MAIB X STYLE` | `x style` | `X Style` |
| `Achitare prin QR MIA\nMaxcredit` | `maxcredit` | `Maxcredit` |
| `BKG*Booking.com Hotel` | `booking.com hotel` | `Booking.com Hotel` |
| `EP*bayshop.com` | `bayshop` | `Bayshop` |
| `LSP*House of Small Won` | `house of small won` | `House of Small Won` |
| `WWW ITICKET MD` | `iticket` | `Iticket` |
| `iTicket` | `iticket` | `iTicket` |
| `glovoapp com` | `glovoapp` | `Glovoapp` |
| `petkit.md` | `petkit` | `Petkit` |
| `AQUATRADE BACIOI_13` | `aquatrade bacioi` | `Aquatrade Bacioi` |
| `ASIAN KITCHEN BAR 4` | `asian kitchen bar` | `Asian Kitchen Bar` |
| `FUTURA BAR ITALIA C3` | `futura bar italia` | `Futura Bar Italia` |
| `FRESH MARKET 2010\nOOD` | `fresh market` | `Fresh Market` |
| `"MERCI 8" B` | `merci` | `Merci` |
| `FIDESCO 108` | `fidesco` | `Fidesco` |
| `2112 Levy Restaurants` | `levy restaurants` | `Levy Restaurants` |
| `FAN COURIER\nCHISINAU12` | `fan courier` | `Fan Courier` |
| `PARCARE DORO16` | `parcare doro` | `Parcare Doro` |
| `Distrikt Coffee` | `distrikt coffee` | `Distrikt Coffee` |
| `OVICO` | `ovico` | `Ovico` |
| `F129` | `f129` | `F129` |
| `FTP KLEIDI` | `ftp kleidi` | `Ftp Kleidi` |
| `FTP PELASGIA` | `ftp pelasgia` | `Ftp Pelasgia` |

A second table of the same shape, not from the fixtures:

| raw | key | display |
|---|---|---|
| `MARKET 24` | `market 24` | `Market 24` |
| `HOTEL CHISINAU` | `hotel chisinau` | `Hotel Chisinau` |
| `NR 10 SELF` | `nr 10 self` | `Nr 10 Self` |
| `7 24` | `7 24` | `7 24` |
| `MAIB` | `maib` | `Maib` |
| `AMAZON MKTPLACE` | `amazon mktplace` | `Amazon Mktplace` |
| `AMAZON PRIME` | `amazon prime` | `Amazon Prime` |
| `PLĂCINTE ȘTEFAN` | `placinte stefan` | `Plăcinte Ștefan` |
| `Plăcinte Ştefan` (cedilla) | `placinte stefan` | `Plăcinte Ştefan` |
| `КАФЕ ПУШКИН 12` | `кафе пушкин` | `Кафе Пушкин` |

`it.each(['', '  ', '***'])` → `null`.

- [ ] **Step 2: Run them and see them fail**

Run: `npm test -- merchant-name`
Expected: FAIL, `Cannot find module './merchant-name'`.

- [ ] **Step 3: Implement `normalizeMerchant` in `src/common/utils/merchant-name.ts`**

One small unexported function per step over `Word { text: string; key: string }[]`, `key` = NFD without `\p{M}`, lower case. What the tests do not settle:

- Quotes and apostrophes are removed, not turned into spaces. Dotted initials (`S.R.L.`) are joined before splitting; dots are then trimmed from the ends of words. `/` separates words, `&` stays a word.
- `*` stays on its word (`BKG*`) until prefixes are stripped, then goes. That keeps `LIDL*1234` apart from `BKG*…`.
- Prefixes, longest first, repeated while one matches and leaves at least one word: exactly the spec's list. Not when the first two words are `maib p2p`.
- Number: `^\p{L}{0,3}\d+\p{L}{0,3}$` on the key. The word before the cut goes too if it is `nr`, `sac`, `filiala` or `store` and is not the first word.
- Places: `md mda ro rou chisinau balti cahul orhei ungheni comrat soroca bucuresti iasi`. Only Moldovan and Romanian ones: foreign city names are often part of a name.
- Fallback when nothing is left, or one word that is generic: `market supermarket hipermarket magazin farmacia apoteca hotel restaurant cafe bar parcare nr`.
- Title case applies when the whole name is upper or lower case; in a word with a digit only the first character changes.

- [ ] **Step 4: Run the tests and see them pass**

Run: `npm test -- merchant-name`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/common/utils/merchant-name.ts src/common/utils/merchant-name.spec.ts
git commit -m "feat(common): merchant name normalizer (HAN-70)"
```

### Task 2: Directory of networks

**Files:**
- Create: `src/common/utils/merchant-networks.ts`
- Modify: `src/common/utils/merchant-name.ts`
- Test: `src/common/utils/merchant-name.spec.ts`

**Interfaces:**
- Consumes: `normalizeMerchant` and its word steps from Task 1.
- Produces: `interface MerchantNetwork { key: string; display: string; names: string[]; match: 'prefix' | 'numbered' }`; `const MERCHANT_NETWORKS: readonly MerchantNetwork[]`. `names` are written in folded form.

- [ ] **Step 1: Write the failing tests**

Add to the fixtures table:

| raw | key | display |
|---|---|---|
| `LINELLA 222` | `linella` | `Linella` |
| `MAIB LINELLA NR35` | `linella` | `Linella` |
| `HIPERMARKET NR 1` | `nr 1` | `Nr 1` |
| `SUPERMARKET NR 1` | `nr 1` | `Nr 1` |
| `NR 1 MOSCOVA SELF\nSER` | `nr 1` | `Nr 1` |
| `"GRANIER" Ion Creanga` | `granier` | `Granier` |
| `LOCAL` | `local` | `Local` |
| `LOCAL 63 C.Iesilor XL` | `local` | `Local` |
| `BONUS 08 D.Cantemir 7` | `bonus` | `Bonus` |
| `KAUFLAND 1240 C (17)` | `kaufland` | `Kaufland` |
| `LIDL BALGARIYA EOOD` | `lidl` | `Lidl` |
| `MEGAIMAGE 0083\nMARASES` | `mega image` | `Mega Image` |
| `McD Store 1384 Berlin` | `mcdonalds` | `McDonald's` |
| `Lukoil SAC 023 Market` | `lukoil` | `Lukoil` |
| `MAIB BEMOL SAC\nLEUSENI` | `bemol` | `Bemol` |
| `PEGAS_PUSKIN` | `pegas` | `Pegas` |
| `LA PLACINTE 17` | `la placinte` | `La Plăcinte` |
| `FRANZELUTA CREANGA` | `franzeluta` | `Franzeluța` |
| `FARMACIA FELICIA F10` | `felicia` | `Felicia` |
| `FARMACIA FAMILIEI SRL` | `farmacia familiei` | `Farmacia Familiei` |
| `DM FILIALA R03L` | `dm` | `dm` |
| `VET-ZOOMAMA Paris` | `vet zoomama` | `Vet-Zoomama` |
| `cineplex md` | `cineplex` | `Cineplex` |
| `MOLDRETAIL GROUP\nF104` | `moldretail` | `Moldretail` |
| `MOLDRETAIL L-01/7` | `moldretail` | `Moldretail` |
| `MAIB APP STARNET\nSOLUTII SR` | `starnet` | `Starnet` |
| `MAIB P2P` | `maib p2p` | `MAIB P2P` |

To the second table:

| raw | key | display |
|---|---|---|
| `LIDL*1234` | `lidl` | `Lidl` |
| `LIDL 1234 CHISINAU MD` | `lidl` | `Lidl` |
| `LOCAL BAR` | `local bar` | `Local Bar` |
| `DM DROGERIE` | `dm drogerie` | `Dm Drogerie` |

Over the directory itself: every entry of `names` gives its network's `key` and `display`; no name appears twice; the network's `display` gives its `key`.

- [ ] **Step 2: Run them and see them fail**

Run: `npm test -- merchant-name`
Expected: FAIL, `Cannot find module './merchant-networks'`.

- [ ] **Step 3: Write `MERCHANT_NETWORKS` and match it between the site and number steps**

Entries, displays and modes: exactly «Справочник сетей» in the spec, plus `{ key: 'maib p2p', display: 'MAIB P2P' }`. Mega Image has the names `mega image` and `megaimage`; other extra names are in the spec. A name matches whole words at the start. `numbered` matches when no word follows, or a number does, directly or after `nr`, `sac`, `filiala`, `store`.

- [ ] **Step 4: Run the whole check**

Run: `npm run verify`
Expected: every step passes; no new suppressions or baseline entries.

- [ ] **Step 5: Commit**

```bash
git add src/common/utils/merchant-networks.ts src/common/utils/merchant-name.ts src/common/utils/merchant-name.spec.ts
git commit -m "feat(common): directory of merchant networks (HAN-70)"
```
