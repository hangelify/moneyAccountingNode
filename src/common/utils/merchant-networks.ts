/** Several shops under one name, however the bank prints each of them. */
export interface MerchantNetwork {
  key: string;
  display: string;
  /** Lower case, no diacritics; whole words at the start of the text. */
  names: string[];
  /**
   * `prefix`: anything may follow the name. `numbered`: only a branch number,
   * for names that are ordinary words ("LOCAL 63", but not "LOCAL BAR").
   */
  match: 'prefix' | 'numbered';
}

/** The first name is the network's key. */
function network(
  match: MerchantNetwork['match'],
  display: string,
  ...names: [string, ...string[]]
): MerchantNetwork {
  return { key: names[0], display, names, match };
}

/** Networks seen in real statements. A changed key must be changed where stored. */
export const MERCHANT_NETWORKS: readonly MerchantNetwork[] = [
  // Groceries
  network('prefix', 'Linella', 'linella'),
  network('numbered', 'Local', 'local'),
  network('prefix', 'Nr 1', 'nr 1', 'hipermarket nr 1', 'supermarket nr 1'),
  network('prefix', 'Kaufland', 'kaufland'),
  network('prefix', 'Lidl', 'lidl'),
  network('prefix', 'Carrefour', 'carrefour'),
  network('prefix', 'Mega Image', 'mega image', 'megaimage'),
  network('prefix', 'Penny', 'penny'),
  network('prefix', 'Aldi', 'aldi'),
  network('prefix', 'Rewe', 'rewe'),
  network('numbered', 'Bonus', 'bonus'),
  network('prefix', 'Franzeluța', 'franzeluta'),
  network('prefix', 'Pegas', 'pegas'),
  network('prefix', 'Rogob', 'rogob'),
  // Cafes
  network('prefix', 'Granier', 'granier'),
  network('prefix', 'La Plăcinte', 'la placinte'),
  network('prefix', "McDonald's", 'mcdonalds', 'mcd'),
  network('prefix', 'KFC', 'kfc'),
  // Fuel
  network('prefix', 'Bemol', 'bemol'),
  network('prefix', 'Lukoil', 'lukoil'),
  network('prefix', 'OMV', 'omv'),
  network('numbered', 'Shell', 'shell'),
  // Pharmacies
  network('prefix', 'Felicia', 'felicia', 'farmacia felicia'),
  network('prefix', 'Farmacia Familiei', 'farmacia familiei'),
  network('prefix', 'Help Net', 'help net'),
  // Other
  network('prefix', 'JYSK', 'jysk'),
  network('numbered', 'Zara', 'zara'),
  network('numbered', 'dm', 'dm'),
  network('prefix', 'Uniqlo', 'uniqlo'),
  network('prefix', 'Vet-Zoomama', 'vet zoomama'),
  network('prefix', 'Zakaz Express', 'zakaz express'),
  network('prefix', 'Cineplex', 'cineplex'),
  network('prefix', 'Starnet', 'starnet'),
  network('prefix', 'Moldretail', 'moldretail'),
  network('prefix', 'MAIB P2P', 'maib p2p'),
];
