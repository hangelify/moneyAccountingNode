import { distinctiveWords, normalizeMerchant } from './merchant-name';
import { MERCHANT_NETWORKS } from './merchant-networks';

type Case = [raw: string, key: string, display: string];

/** Descriptions as maib prints them (test/fixtures/bank-statements/maib). */
const FROM_STATEMENTS: Case[] = [
  ['CASA CURATA', 'casa curata', 'Casa Curata'],
  ['MARKET CASA 2', 'market casa', 'Market Casa'],
  ['MARKET CASA 3', 'market casa', 'Market Casa'],
  ['MARKET SINCER', 'market sincer', 'Market Sincer'],
  ['FARMACIA SALUT SRL', 'farmacia salut', 'Farmacia Salut'],
  ['S.A. "SUPRATEN"', 'supraten', 'Supraten'],
  ['ICS PREMIER ENERGY\nSRL', 'premier energy', 'Premier Energy'],
  ['DENDRARIU IM', 'dendrariu', 'Dendrariu'],
  ['NEA ODOS AE', 'nea odos', 'Nea Odos'],
  ['SportKultur GmbH', 'sportkultur', 'SportKultur'],
  ['MAIB APP SA\nENERGOCOM', 'energocom', 'Energocom'],
  ['Energocom', 'energocom', 'Energocom'],
  ['MAIB APP MOLDCELL', 'moldcell', 'Moldcell'],
  ['MAIB X STYLE', 'x style', 'X Style'],
  ['Achitare prin QR MIA\nMaxcredit', 'maxcredit', 'Maxcredit'],
  ['BKG*Booking.com Hotel', 'booking.com hotel', 'Booking.com Hotel'],
  ['EP*bayshop.com', 'bayshop', 'Bayshop'],
  ['LSP*House of Small Won', 'house of small won', 'House of Small Won'],
  ['WWW ITICKET MD', 'iticket', 'Iticket'],
  ['iTicket', 'iticket', 'iTicket'],
  ['glovoapp com', 'glovoapp', 'Glovoapp'],
  ['petkit.md', 'petkit', 'Petkit'],
  ['AQUATRADE BACIOI_13', 'aquatrade bacioi', 'Aquatrade Bacioi'],
  ['ASIAN KITCHEN BAR 4', 'asian kitchen bar', 'Asian Kitchen Bar'],
  ['FUTURA BAR ITALIA C3', 'futura bar italia', 'Futura Bar Italia'],
  ['FRESH MARKET 2010\nOOD', 'fresh market', 'Fresh Market'],
  ['"MERCI 8" B', 'merci', 'Merci'],
  ['FIDESCO 108', 'fidesco', 'Fidesco'],
  ['2112 Levy Restaurants', 'levy restaurants', 'Levy Restaurants'],
  ['FAN COURIER\nCHISINAU12', 'fan courier', 'Fan Courier'],
  ['PARCARE DORO16', 'parcare doro', 'Parcare Doro'],
  ['Distrikt Coffee', 'distrikt coffee', 'Distrikt Coffee'],
  ['OVICO', 'ovico', 'Ovico'],
  ['F129', 'f129', 'F129'],
  ['FTP KLEIDI', 'ftp kleidi', 'Ftp Kleidi'],
  ['FTP PELASGIA', 'ftp pelasgia', 'Ftp Pelasgia'],
  ['LINELLA 222', 'linella', 'Linella'],
  ['MAIB LINELLA NR35', 'linella', 'Linella'],
  ['HIPERMARKET NR 1', 'nr 1', 'Nr 1'],
  ['SUPERMARKET NR 1', 'nr 1', 'Nr 1'],
  ['NR 1 MOSCOVA SELF\nSER', 'nr 1', 'Nr 1'],
  ['"GRANIER" Ion Creanga', 'granier', 'Granier'],
  ['LOCAL', 'local', 'Local'],
  ['LOCAL 63 C.Iesilor XL', 'local', 'Local'],
  ['BONUS 08 D.Cantemir 7', 'bonus', 'Bonus'],
  ['KAUFLAND 1240 C (17)', 'kaufland', 'Kaufland'],
  ['LIDL BALGARIYA EOOD', 'lidl', 'Lidl'],
  ['MEGAIMAGE 0083\nMARASES', 'mega image', 'Mega Image'],
  ['McD Store 1384 Berlin', 'mcdonalds', "McDonald's"],
  ['Lukoil SAC 023 Market', 'lukoil', 'Lukoil'],
  ['MAIB BEMOL SAC\nLEUSENI', 'bemol', 'Bemol'],
  ['PEGAS_PUSKIN', 'pegas', 'Pegas'],
  ['LA PLACINTE 17', 'la placinte', 'La Plăcinte'],
  ['FRANZELUTA CREANGA', 'franzeluta', 'Franzeluța'],
  ['FARMACIA FELICIA F10', 'felicia', 'Felicia'],
  ['FARMACIA FAMILIEI SRL', 'farmacia familiei', 'Farmacia Familiei'],
  ['DM FILIALA R03L', 'dm', 'dm'],
  ['VET-ZOOMAMA Paris', 'vet zoomama', 'Vet-Zoomama'],
  ['cineplex md', 'cineplex', 'Cineplex'],
  ['MOLDRETAIL GROUP\nF104', 'moldretail', 'Moldretail'],
  ['MOLDRETAIL L-01/7', 'moldretail', 'Moldretail'],
  ['MAIB APP STARNET\nSOLUTII SR', 'starnet', 'Starnet'],
  ['MAIB P2P', 'maib p2p', 'MAIB P2P'],
  ['SOLARA PARFUM SRL\nSC', 'solara parfum', 'Solara Parfum'],
];

const OTHER_CASES: Case[] = [
  ['MARKET 24', 'market 24', 'Market 24'],
  ['HOTEL CHISINAU', 'hotel chisinau', 'Hotel Chisinau'],
  ['NR 10 SELF', 'nr 10 self', 'Nr 10 Self'],
  ['7 24', '7 24', '7 24'],
  ['MAIB', 'maib', 'Maib'],
  ['AMAZON MKTPLACE', 'amazon mktplace', 'Amazon Mktplace'],
  ['AMAZON PRIME', 'amazon prime', 'Amazon Prime'],
  ['PLĂCINTE ȘTEFAN', 'placinte stefan', 'Plăcinte Ștefan'],
  ['Plăcinte Ştefan', 'placinte stefan', 'Plăcinte Ştefan'],
  ['КАФЕ ПУШКИН 12', 'кафе пушкин', 'Кафе Пушкин'],
  ['LIDL*1234', 'lidl', 'Lidl'],
  ['LIDL 1234 CHISINAU MD', 'lidl', 'Lidl'],
  ['LOCAL BAR', 'local bar', 'Local Bar'],
  ['DM DROGERIE', 'dm drogerie', 'Dm Drogerie'],
  // A legal form, a number or a site address around a known name.
  ['I.C.S. "LUKOIL-MOLDOVA" S.R.L.', 'lukoil', 'Lukoil'],
  ['S.R.L. "MOLDRETAIL GROUP"', 'moldretail', 'Moldretail'],
  ['S.C. KAUFLAND ROMANIA S.R.L.', 'kaufland', 'Kaufland'],
  ['12 KAUFLAND BOTANICA', 'kaufland', 'Kaufland'],
  ['PETKIT.MD S.R.L.', 'petkit', 'Petkit'],
  ['PETKIT.MD 12', 'petkit', 'Petkit'],
  ['NETFLIX COM 12', 'netflix', 'Netflix'],
  ['ICS MAIB LEASING', 'leasing', 'Leasing'],
  ['MAIB SA', 'maib', 'Maib'],
  ['POS *', 'pos', 'Pos'],
  ['PAYPAL *STEAM', 'paypal steam', 'Paypal Steam'],
  // How receipts print a branch number.
  ['Hipermarket Nr.1', 'nr 1', 'Nr 1'],
  ['HIPERMARKET NR1', 'nr 1', 'Nr 1'],
  ['LOCAL NR.63', 'local', 'Local'],
  ['ANDYS NR.5', 'andys', 'Andys'],
  ['STARBUCKS #55', 'starbucks', 'Starbucks'],
  // Generic words only: the text is kept, or unrelated shops would merge.
  ['CAFE BAR 12', 'cafe bar 12', 'Cafe Bar 12'],
  ['CAFE BAR 7', 'cafe bar 7', 'Cafe Bar 7'],
  ['HOTEL RESTAURANT 5', 'hotel restaurant 5', 'Hotel Restaurant 5'],
  ['SHOP 5', 'shop 5', 'Shop 5'],
  ['TAXI 14700', 'taxi 14700', 'Taxi 14700'],
  ['GARA CHISINAU', 'gara chisinau', 'Gara Chisinau'],
  ['МАГАЗИН №5', 'магазин 5', 'Магазин 5'],
  ['АПТЕКА 7', 'аптека 7', 'Аптека 7'],
  ['MAIB MARKET 24', 'market 24', 'Market 24'],
  ['BKG*HOTEL 5', 'hotel 5', 'Hotel 5'],
];

const CASES = [...FROM_STATEMENTS, ...OTHER_CASES];

describe('normalizeMerchant', () => {
  it.each(CASES)('%j is %j, shown as %j', (raw, key, display) => {
    expect(normalizeMerchant(raw)).toEqual({ key, display });
  });

  // A market named after `display` must be found again by its name.
  it.each(CASES)(
    'the name shown for %j has the same key',
    (_raw, key, display) => {
      expect(normalizeMerchant(display)?.key).toBe(key);
    },
  );

  it.each(['', '  ', '***'])('%j is no name', (raw) => {
    expect(normalizeMerchant(raw)).toBeNull();
  });
});

// An uploaded file may hold any text, and names are cleaned while a request
// waits (HAN-78). Each took seconds, or would with a longer text.
describe('normalizeMerchant: hostile text', () => {
  const LONG: [name: string, raw: string][] = [
    ['www', `${'www '.repeat(4_000)}x`],
    ['com', `x${' com'.repeat(4_000)}`],
    ['www.', `${'www.'.repeat(4_000)}x`],
    ['.com', `x${'.com'.repeat(4_000)}`],
    ['pos', `${'pos '.repeat(4_000)}x`],
    ['srl www', `${'srl www '.repeat(2_000)}x`],
    ['wide ligatures', '\u{FDFA}'.repeat(16_000)],
    ['combining marks', `a${'\u0301\u0316'.repeat(8_000)}`],
  ];

  it.each(LONG)('cleans a long run of %s quickly', (_name, raw) => {
    const started = performance.now();
    normalizeMerchant(raw);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it.each(LONG)('cleans many lines of %s quickly', (_name, raw) => {
    const line = raw.slice(-500);
    const started = performance.now();
    for (let i = 0; i < 1_000; i++) normalizeMerchant(line);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('does not cut a character in two', () => {
    const name = normalizeMerchant('\u{1F600}'.repeat(4_001));
    expect(name?.display).not.toMatch(/\p{Cs}/u);
  });
});

describe('distinctiveWords', () => {
  it.each([
    ['FARMACIA SALUT 5', ['salut']],
    // Folded as the key is.
    ['Аптека Семейная', ['семеиная']],
    ['MARKET 24', ['24']],
    ['***', []],
  ])('%s', (raw, words) => {
    expect(distinctiveWords(raw)).toEqual(words);
  });
});

describe('MERCHANT_NETWORKS', () => {
  const names = MERCHANT_NETWORKS.flatMap((network) =>
    network.names.map((name) => ({ name, network })),
  );

  it.each(names)('$name is $network.display', ({ name, network }) => {
    const { key, display } = network;
    expect(normalizeMerchant(name)).toEqual({ key, display });
    expect(normalizeMerchant(display)?.key).toBe(key);
  });

  it('lists every name once', () => {
    const all = names.map(({ name }) => name);
    expect(all).toEqual([...new Set(all)]);
  });
});
