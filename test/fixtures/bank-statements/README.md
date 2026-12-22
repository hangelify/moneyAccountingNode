# Bank statement fixtures

Anonymized real bank statements for the bank import (epic HAN-37): parsers,
transaction fingerprints, merchant normalization. One folder per bank; each
statement is two files named by its period:

- `<from>_<to>.json` — every text item of every page with its coordinates
  (`s` text, `x`/`y` baseline in PDF points from the bottom-left, `w`/`h`,
  `f` index into `fonts`). Parser unit tests read this.
- `<from>_<to>.pdf` — a synthetic PDF drawn from the JSON at the same
  coordinates in Liberation Sans (`fonts/`, SIL OFL 1.1). End-to-end tests
  read this; it re-reads into exactly the same JSON.

The real statements never enter the repository.

## Adding a statement

```bash
npm run fixtures:bank-statement -- <real statement.pdf> test/fixtures/bank-statements/<bank>/<from>_<to>
```

The script (`scripts/bank-statement-fixtures.ts`) reads the personal values
from the statement header at run time — client name, account number, IBAN,
card masks of the `#Cardul` sections — and stores them nowhere. It writes
nothing unless all checks pass:

1. the leak detector finds the personal values in the original (it works);
2. after replacement no name token (≥3 letters; compared without
   diacritics and case, hyphenated names split, also across a wrapped
   description line), account fragment (≥6 digits), IBAN, IBAN-shaped
   string, 13–19 digit run or masked card tail other than `0000` remains;
3. the rendered PDF re-reads into the same text, in the same order, within
   0.5 pt.

Output is deterministic: rerunning on the same statement gives identical files.

Only the header parser knows maib's labels (`Client:`, `Număr cont:`,
`Cod IBAN:`, `#Cont`, `#Cardul`); another bank needs its labels added to
`scripts/bank-statement-fixtures/anonymize.ts`.

## What is replaced, what stays

| Value | Becomes |
|---|---|
| Client name / `FIRST L.` | `ION POPESCU` / `ION P.` |
| Account number | `1` + zeros + `1`, same length, also inside descriptions |
| IBAN | `MD00` + bank letters + fake account, same length |
| Card mask (`***1234`, `******1234`), anywhere in the statement | BIN (first 6 digits, the bank's public product code) stays; last 4 digits → `0000` |

Amounts, dates, merchant names and the bank's own details stay: parsers,
fingerprints and merchant normalization are tested on them.

## Manual check before committing

The script's checks cover the known values. Before committing, also look
for what it cannot know (names of people in transfer descriptions, phone
numbers, addresses), and confirm the header values are gone — the values
are read from the real PDF and never written to a file:

```bash
PDF=<real statement.pdf>; F=test/fixtures/bank-statements/<bank>/<from>_<to>
H=$(pdftotext -l 1 -layout "$PDF" -)
for v in $(echo "$H" | grep -oP 'Client:\s+\K.*') \
         $(echo "$H" | grep -oP 'Număr cont:\s+\K\d+') \
         $(echo "$H" | grep -oP 'Cod IBAN:\s+\K\S+'); do
  { cat "$F.json"; pdftotext -layout "$F.pdf" -; } | grep -ci -- "$v"
done   # every line must print 0
grep -o '\*\{3,\}[0-9]\{4\}' "$F.json" | sort -u   # only …0000 tails
```
