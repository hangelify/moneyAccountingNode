import { cutText } from './cut-text';
import { MERCHANT_NETWORKS, type MerchantNetwork } from './merchant-networks';

export interface MerchantName {
  /** For comparison: lower case, no diacritics. */
  key: string;
  /** For people: the name of a market created from it. */
  display: string;
}

/** A word as printed, and folded for comparison. */
interface Word {
  text: string;
  key: string;
}

/** What banks and payment services print before the merchant; longest first. */
const PREFIXES = [
  ['achitare', 'prin', 'qr', 'mia'],
  ['maib', 'app'],
  ['maib'],
  ['pos'],
  ['purchase'],
  ['achitare'],
  ['bkg*'],
  ['ep*'],
  ['lsp*'],
];
/** maib's own transfer service: here `maib` is the name, not a prefix. */
const MAIB_P2P = ['maib', 'p2p'];

/** Words that introduce the number of a branch. */
const BRANCH_WORDS = new Set(['nr', 'sac', 'filiala', 'store']);

const LEGAL_FORMS = new Set([
  'srl',
  'sc',
  'sa',
  'ics',
  'im',
  'ao',
  'ae',
  'ood',
  'eood',
  'gmbh',
]);

/** Only Moldova and Romania: a foreign city is often part of the name. */
const PLACES = new Set([
  'md',
  'mda',
  'ro',
  'rou',
  'chisinau',
  'balti',
  'cahul',
  'orhei',
  'ungheni',
  'comrat',
  'soroca',
  'bucuresti',
  'iasi',
]);

/**
 * These alone name no merchant: "MARKET 24" is not every other market.
 * Folded, as keys are.
 */
const GENERIC_WORDS = new Set([
  'market',
  'supermarket',
  'hipermarket',
  'minimarket',
  'magazin',
  'shop',
  'store',
  'alimentara',
  'farmacia',
  'apoteca',
  'hotel',
  'restaurant',
  'cafe',
  'cafenea',
  'coffee',
  'bar',
  'pizza',
  'club',
  'studio',
  'gym',
  'taxi',
  'parcare',
  'atm',
  'gara',
  'aeroport',
  'primaria',
  'scoala',
  'gradinita',
  'nr',
  'маркет',
  'супермаркет',
  'магазин',
  'аптека',
  'кафе',
  'бар',
  'ресторан',
  'гостиница',
]);

/**
 * Names are cleaned while a request waits, and the text may come from an
 * uploaded file. No real name comes near these limits: a longer text is cut,
 * and what is left after the last pass is the name.
 */
const MAX_LENGTH = 1_000;
const MAX_PASSES = 8;

const NUMBER = /^\p{L}{0,3}\d+\p{L}{0,3}$/u;

/**
 * One key for every spelling of a merchant, whether a bank or a receipt
 * printed it (HAN-70). Null when the text holds no word at all. Changing the
 * rules changes keys that are already stored.
 */
export function normalizeMerchant(raw: string): MerchantName | null {
  const words = splitWords(raw);
  if (dropStars(words).length === 0) return null;

  const printed = dropStars(stripPrefixes(words));
  let name = words;
  // Repeated, as what one pass uncovers may itself be a prefix, a site or a
  // network: "S.R.L. MOLDRETAIL GROUP", "PETKIT.MD 12".
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const before = name;
    const merchant = stripSite(dropStars(stripPrefixes(trimForms(before))));
    const network = findNetwork(merchant);
    if (network) return { key: network.key, display: network.display };

    name = trimForms(cutAtNumber(merchant));
    if (toKey(name) === toKey(before)) break;
  }
  return toName(isDistinctive(name) ? name : printed);
}

/** The words of the name's key without the generic ones; none for a text of no words. */
export function distinctiveWords(raw: string): string[] {
  const words = normalizeMerchant(raw)?.key.split(' ') ?? [];
  return words.filter((word) => !GENERIC_WORDS.has(word));
}

function toWord(text: string): Word {
  const key = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return { text, key };
}

/** A star stays on its word: `BKG*` is a prefix, `LIDL*` is not. */
function splitWords(raw: string): Word[] {
  const text = cutText(raw, MAX_LENGTH)
    // Before NFKC, which turns the numero sign into the word "No".
    .replace(/[#№]\s*(?=\d)/g, ' ')
    .normalize('NFKC');
  return (
    // Again, as one character may have become eighteen.
    cutText(text, MAX_LENGTH)
      .replace(/["'`„“”«»‘’ʼ]/g, '')
      .replace(/(?<!\p{L})(?:\p{L}\.)+\p{L}\.?(?!\p{L})/gu, (initials) =>
        initials.replaceAll('.', ''),
      )
      // "Nr.1", "NR35": the same as "nr 1".
      .replace(/(?<!\p{L})nr\.?(?=\d)/giu, 'nr ')
      .replaceAll('*', '* ')
      .split(/[\s_\-(),/]+/)
      .map((text) => text.replace(/^\.+/, '').replace(/(?<!\.)\.+$/, ''))
      .filter((text) => text !== '' && text !== '*')
      .map(toWord)
  );
}

function dropStars(words: Word[]): Word[] {
  return words
    .map((word) =>
      word.text.includes('*') ? toWord(word.text.replaceAll('*', '')) : word,
    )
    .filter(({ text }) => text !== '');
}

function startsWith(words: Word[], keys: string[], start = 0): boolean {
  return keys.every((key, i) => words[start + i]?.key === key);
}

function stripPrefixes(words: Word[]): Word[] {
  let start = 0;
  const prefixAt = (at: number): string[] | undefined =>
    PREFIXES.find(
      (keys) => keys.length < words.length - at && startsWith(words, keys, at),
    );
  while (!startsWith(words, MAIB_P2P, start)) {
    const prefix = prefixAt(start);
    if (!prefix) break;
    start += prefix.length;
  }
  return words.slice(start);
}

/** `www` and `.md`, `.ro`, `.com`, whether printed with dots or spaces. */
function stripSite(words: Word[]): Word[] {
  const rest = [...words];
  if (rest.length > 1 && /^www$/i.test(rest[0]?.text ?? '')) rest.shift();
  if (rest.length > 1 && /^(?:md|ro|com)$/i.test(rest.at(-1)?.text ?? '')) {
    rest.pop();
  }
  replaceIn(rest, 0, /^www\.(?=.)/i);
  replaceIn(rest, rest.length - 1, /(?<=.)\.(?:md|ro|com)$/i);
  return rest;
}

/** Removes a part of one word. */
function replaceIn(words: Word[], index: number, part: RegExp): void {
  const word = words[index];
  if (word && part.test(word.text)) {
    words[index] = toWord(word.text.replace(part, ''));
  }
}

function findNetwork(words: Word[]): MerchantNetwork | undefined {
  return MERCHANT_NETWORKS.find(({ names, match }) =>
    names.some((name) => {
      const keys = name.split(' ');
      return (
        startsWith(words, keys) &&
        (match === 'prefix' || isBranchNumber(words.slice(keys.length)))
      );
    }),
  );
}

/** Nothing, or a number, alone or introduced: "63", "nr 5", "filiala R03L". */
function isBranchNumber(words: Word[]): boolean {
  const [first, second] = words;
  if (!first) return true;
  const number = second && BRANCH_WORDS.has(first.key) ? second : first;
  return NUMBER.test(number.key);
}

/** Drops leading numbers, then everything from the next one on. */
function cutAtNumber(words: Word[]): Word[] {
  const first = words.findIndex(({ key }) => !NUMBER.test(key));
  if (first < 0) return [];
  // "CHISINAU12": a long word with digits glued on is still a word.
  const rest = words.slice(first).map((word) => {
    const letters = /^(\p{L}{4,})\d+$/u.exec(word.text)?.[1];
    return letters === undefined ? word : toWord(letters);
  });
  const number = rest.findIndex(({ key }) => NUMBER.test(key));
  if (number < 0) return rest;
  const introduced =
    number > 1 && BRANCH_WORDS.has(rest[number - 1]?.key ?? '');
  return rest.slice(0, introduced ? number - 1 : number);
}

/** Drops legal forms at both ends and places at the end, never the last word. */
function trimForms(words: Word[]): Word[] {
  let start = 0;
  let end = words.length;
  const keyAt = (i: number): string => words[i]?.key ?? '';
  while (end - start > 1 && LEGAL_FORMS.has(keyAt(start))) start++;
  while (
    end - start > 1 &&
    (LEGAL_FORMS.has(keyAt(end - 1)) || PLACES.has(keyAt(end - 1)))
  ) {
    end--;
  }
  return words.slice(start, end);
}

function isDistinctive(words: Word[]): boolean {
  return words.some(({ key }) => !GENERIC_WORDS.has(key));
}

function toKey(words: Word[]): string {
  return words.map(({ key }) => key).join(' ');
}

function toName(words: Word[]): MerchantName {
  const text = words.map((word) => word.text).join(' ');
  const oneCase = text === text.toUpperCase() || text === text.toLowerCase();
  return {
    key: toKey(words),
    display: oneCase ? words.map(titleCase).join(' ') : text,
  };
}

function titleCase({ text }: Word): string {
  const [first = '', ...others] = text;
  const rest = others.join('');
  return first.toUpperCase() + (/\d/.test(text) ? rest : rest.toLowerCase());
}
