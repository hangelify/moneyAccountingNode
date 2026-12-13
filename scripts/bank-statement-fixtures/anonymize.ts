import type { FixtureItem, FixturePage } from './types';

/** Personal values of a statement, found in its header at run time. */
export interface Secrets {
  fullName: string;
  /** `FIRST L.` as the `#Cont` row shows it. */
  shortName: string;
  account: string;
  iban: string;
  /**
   * Card masks from `#Cardul` rows, e.g. `123456******7890`. Reported only:
   * every masked card tail in the statement is replaced, listed or not.
   */
  cards: string[];
}

const FAKE_NAME = 'ION POPESCU';
const FAKE_SHORT_NAME = 'ION P.';
const FAKE_CARD_TAIL = '0000';
const ROW_TOLERANCE_PT = 1.5;
const MASKED_CARD_TAIL = /(\*{3})\d{4}(?!\d)/g;

const sameRow = (a: FixtureItem, b: FixtureItem): boolean =>
  Math.abs(a.y - b.y) <= ROW_TOLERANCE_PT;

/** The items right of `anchor` on its row, left to right. */
function rowAfter(page: FixturePage, anchor: FixtureItem): FixtureItem[] {
  return page.items
    .filter((o) => o !== anchor && sameRow(o, anchor) && o.x > anchor.x)
    .sort((a, b) => a.x - b.x);
}

const labelOn = (
  page: FixturePage | undefined,
  label: string,
): FixtureItem | undefined => page?.items.find((i) => i.s.trim() === label);

function valueRightOf(pages: FixturePage[], label: string): string {
  const page = pages[0];
  const anchor = labelOn(page, label);
  const value = page && anchor ? rowAfter(page, anchor)[0]?.s.trim() : '';
  if (!value) throw new Error(`header label not found: ${label}`);
  return value;
}

/**
 * The client name: every item right of `Client:` on its row, plus lines it
 * wraps onto above the `Număr cont:` row.
 */
function clientName(pages: FixturePage[]): string {
  const page = pages[0];
  const label = labelOn(page, 'Client:');
  const next = labelOn(page, 'Număr cont:');
  if (!page || !label) throw new Error('header label not found: Client:');
  const below = next?.y ?? -Infinity;
  const parts = page.items
    .filter(
      (o) =>
        o.x > label.x &&
        (sameRow(o, label) ||
          (o.y < label.y && o.y > below + ROW_TOLERANCE_PT)),
    )
    .sort((a, b) => b.y - a.y || a.x - b.x)
    .map((o) => o.s.trim());
  const name = parts.join(' ').trim();
  if (!name) throw new Error('header label not found: Client:');
  return name;
}

/** Rows that start with `marker` (`#Cont`, `#Cardul`), as the items after it. */
function markedRows(pages: FixturePage[], marker: string): string[][] {
  return pages.flatMap((page) =>
    page.items
      .filter((i) => i.s.trim() === marker)
      .map((anchor) => rowAfter(page, anchor).map((o) => o.s.trim())),
  );
}

const lastDigits = (mask: string): string => /(\d{4})$/.exec(mask)?.[1] ?? '';

/** Finds the personal values from the statement header and section rows. */
export function findSecrets(pages: FixturePage[]): Secrets {
  const fullName = clientName(pages);
  const account = valueRightOf(pages, 'Număr cont:');
  const iban = valueRightOf(pages, 'Cod IBAN:').replace(/\s/g, '');
  const contRow = markedRows(pages, '#Cont')[0] ?? [];
  const [first = '', last = ''] = fullName.split(/\s+/);
  const shortName =
    contRow.find((s) => !/^\d+$/.test(s)) ?? `${first} ${last.charAt(0)}.`;
  const cards = [
    ...new Set(
      markedRows(pages, '#Cardul')
        .map((row) => row[0] ?? '')
        .filter((mask) => lastDigits(mask) !== ''),
    ),
  ];
  return { fullName, shortName, account, iban, cards };
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const fakeAccount = (account: string): string =>
  account.length < 2 ? '1' : `1${'0'.repeat(account.length - 2)}1`;

function fakeIban(secrets: Secrets): string {
  const head = `MD00${secrets.iban.slice(4, 6)}`;
  return (
    head +
    fakeAccount(secrets.account).padStart(
      secrets.iban.length - head.length,
      '0',
    )
  );
}

/** Replacement rules, longest personal value first. */
function rules(secrets: Secrets): [RegExp, string][] {
  const named: [string, string][] = [
    [secrets.iban, fakeIban(secrets)],
    [secrets.fullName, FAKE_NAME],
    [secrets.shortName, FAKE_SHORT_NAME],
    [secrets.account, fakeAccount(secrets.account)],
  ];
  const byValue = named
    .toSorted(([a], [b]) => b.length - a.length)
    .map(([from, to]): [RegExp, string] => [
      new RegExp(escape(from), 'gi'),
      to,
    ]);
  // Every masked card tail, including cards with no `#Cardul` section.
  const cards: [RegExp, string] = [MASKED_CARD_TAIL, `$1${FAKE_CARD_TAIL}`];
  return [...byValue, cards];
}

/** New pages with every personal value replaced; the input is not changed. */
export function anonymize(
  pages: FixturePage[],
  secrets: Secrets,
): FixturePage[] {
  const replace = rules(secrets);
  return pages.map((page) => ({
    ...page,
    items: page.items.map((item) => ({
      ...item,
      s: replace.reduce((s, [from, to]) => s.replace(from, to), item.s),
    })),
  }));
}

const MIN_NAME_TOKEN = 3;
const MIN_ACCOUNT_FRAGMENT = 6;
const IBAN_MIN_LENGTH = 14;

/**
 * Unspaced strings shaped like an IBAN: 2 letters, 2 digits, then letters or
 * digits. A spaced IBAN of this client is caught by the exact IBAN check.
 */
function ibanLike(text: string): string[] {
  const out: string[] = [];
  for (const word of text.match(/[A-Z0-9]+/g) ?? []) {
    // From the first `LLDD` in the word: its tail (e.g. `AG00…`) is not another IBAN.
    const start = Array.from({ length: word.length }, (_, i) => i).find((i) =>
      /^[A-Z]{2}\d{2}$/.test(word.slice(i, i + 4)),
    );
    if (start !== undefined && word.length - start >= IBAN_MIN_LENGTH) {
      out.push(word.slice(start));
    }
  }
  return out;
}

const CARD_NUMBER_LIKE = /\d{13,19}/;

/** 4-digit runs right after a `*` mask, e.g. `7890` in `1234******7890`. */
function maskedTails(text: string): string[] {
  return [...text.matchAll(/\d+/g)]
    .filter((m) => m[0].length === 4 && text.charAt(m.index - 1) === '*')
    .map((m) => m[0]);
}

/** Every 6-digit window of the account number. */
function accountFragments(account: string): string[] {
  const digits = account.replace(/\D/g, '');
  const out: string[] = [];
  for (let i = 0; i + MIN_ACCOUNT_FRAGMENT <= digits.length; i++) {
    out.push(digits.slice(i, i + MIN_ACCOUNT_FRAGMENT));
  }
  return out;
}

/** Upper case without diacritics: `Ștefănescu`, `ŞTEFĂNESCU` → `STEFANESCU`. */
const fold = (s: string): string =>
  s.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();

function nameTokens(secrets: Secrets): string[] {
  return fold(`${secrets.fullName} ${secrets.shortName}`)
    .split(/[\s.-]+/)
    .filter((t) => t.length >= MIN_NAME_TOKEN);
}

const hasName = (text: string, secrets: Secrets): boolean =>
  nameTokens(secrets).some((t) => fold(text).includes(t));

/** What kind of personal value `text` still holds, or null. */
function leakIn(text: string, secrets: Secrets): string | null {
  const upper = text.toUpperCase();
  if (hasName(text, secrets)) return 'client name';
  const runs = text.match(/\d+/g) ?? [];
  const fragments = accountFragments(secrets.account);
  if (runs.some((r) => fragments.some((f) => r.includes(f)))) {
    return 'account number';
  }
  const compact = upper.replace(/\s/g, '');
  if (compact.includes(secrets.iban.toUpperCase())) return 'IBAN';
  // The fake IBAN is the one IBAN-shaped, long-digit string allowed.
  const rest = upper.replaceAll(fakeIban(secrets), ' ');
  if (ibanLike(rest).length > 0) return 'IBAN-like string';
  if (CARD_NUMBER_LIKE.test(rest)) return 'card-number-like digits';
  if (maskedTails(text).some((t) => t !== FAKE_CARD_TAIL)) {
    return 'card digits';
  }
  return null;
}

/** Where personal values remain, as `page P item I: <kind>`; never the values. */
export function findLeaks(pages: FixturePage[], secrets: Secrets): string[] {
  return pages.flatMap((page, p) =>
    page.items.flatMap((item, i) => {
      const next = page.items[i + 1];
      // A description wraps at a fixed width, possibly mid-name.
      const wrapsInto =
        next &&
        Math.abs(next.x - item.x) <= ROW_TOLERANCE_PT &&
        next.y < item.y;
      const kind =
        leakIn(item.s, secrets) ??
        (wrapsInto && hasName(item.s + next.s, secrets) ? 'client name' : null);
      return kind ? [`page ${String(p + 1)} item ${String(i)}: ${kind}`] : [];
    }),
  );
}
