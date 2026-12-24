import { normalizeMerchant } from './merchant-name';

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
