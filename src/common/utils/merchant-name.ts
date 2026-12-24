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

/** Alone these name no merchant: "MARKET 24" is not every other market. */
const GENERIC_WORDS = new Set([
  'market',
  'supermarket',
  'hipermarket',
  'magazin',
  'farmacia',
  'apoteca',
  'hotel',
  'restaurant',
  'cafe',
  'bar',
  'parcare',
  'nr',
]);

const NUMBER = /^\p{L}{0,3}\d+\p{L}{0,3}$/u;

/**
 * One key for every spelling of a merchant, whether a bank or a receipt
 * printed it (HAN-70). Null when the text holds no word at all. Changing the
 * rules changes keys that are already stored.
 */
export function normalizeMerchant(raw: string): MerchantName | null {
  const words = splitWords(raw);
  const all = dropStars(words);
  if (all.length === 0) return null;

  const merchant = stripSite(dropStars(stripPrefixes(words)));
  const network = findNetwork(merchant);
  if (network) return { key: network.key, display: network.display };

  const name = trimForms(cutAtNumber(merchant));
  return toName(isDistinctive(name) ? name : all);
}

function toWord(text: string): Word {
  const key = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return { text, key };
}

/** A star stays on its word: `BKG*` is a prefix, `LIDL*` is not. */
function splitWords(raw: string): Word[] {
  return raw
    .normalize('NFKC')
    .replace(/["'`„“”«»‘’ʼ]/g, '')
    .replace(/(?<!\p{L})(?:\p{L}\.)+\p{L}\.?(?!\p{L})/gu, (initials) =>
      initials.replaceAll('.', ''),
    )
    .replaceAll('*', '* ')
    .split(/[\s_\-(),/]+/)
    .map((text) => text.replace(/^\.+/, '').replace(/(?<!\.)\.+$/, ''))
    .filter((text) => text !== '')
    .map(toWord);
}

function dropStars(words: Word[]): Word[] {
  return words
    .map(({ text }) => toWord(text.replaceAll('*', '')))
    .filter(({ text }) => text !== '');
}

function startsWith(words: Word[], keys: string[]): boolean {
  return keys.every((key, i) => words[i]?.key === key);
}

function stripPrefixes(words: Word[]): Word[] {
  let rest = words;
  while (!startsWith(rest, MAIB_P2P)) {
    const current = rest;
    const prefix = PREFIXES.find(
      (keys) => keys.length < current.length && startsWith(current, keys),
    );
    if (!prefix) break;
    rest = rest.slice(prefix.length);
  }
  return rest;
}

/** `www` and `.md`, `.ro`, `.com`, whether printed with dots or spaces. */
function stripSite(words: Word[]): Word[] {
  const texts = words.map(({ text }) => text);
  if (texts.length > 1 && /^www$/i.test(texts[0] ?? '')) texts.shift();
  if (texts.length > 1 && /^(?:md|ro|com)$/i.test(texts.at(-1) ?? '')) {
    texts.pop();
  }
  return texts
    .map((text, i) => {
      const start = i === 0 ? text.replace(/^www\.(?=.)/i, '') : text;
      return i === texts.length - 1
        ? start.replace(/(?<=.)\.(?:md|ro|com)$/i, '')
        : start;
    })
    .map(toWord);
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
  const rest = words
    .slice(first)
    .map(({ text }) => toWord(text.replace(/^(\p{L}{4,})\d+$/u, '$1')));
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
  const [first, ...others] = words;
  return (
    first !== undefined && (others.length > 0 || !GENERIC_WORDS.has(first.key))
  );
}

function toName(words: Word[]): MerchantName {
  const text = words.map((word) => word.text).join(' ');
  const oneCase = text === text.toUpperCase() || text === text.toLowerCase();
  return {
    key: words.map((word) => word.key).join(' '),
    display: oneCase ? words.map(titleCase).join(' ') : text,
  };
}

function titleCase({ text }: Word): string {
  const [first = '', ...others] = text;
  const rest = others.join('');
  return first.toUpperCase() + (/\d/.test(text) ? rest : rest.toLowerCase());
}
