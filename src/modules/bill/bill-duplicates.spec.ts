import { BillSource } from '../../types/bill-source.enum';
import { Currency } from '../../types/currency.enum';
import {
  mergeCandidates,
  rankCandidates,
  type CandidateRow,
  type DuplicateProbe,
  type MatchReason,
  type RankedCandidate,
} from './bill-duplicates';

const probe: DuplicateProbe = {
  amount: 100,
  currency: Currency.MDL,
  bill_date: '2026-10-03',
  market_id: null,
  market_name: 'Linella',
  fiscal_register_id: null,
  fiscal_receipt_number: null,
  purchase_time: null,
};

let seq = 0;
const row = (over: Partial<CandidateRow> = {}): CandidateRow => ({
  ...probe,
  id: `row-${++seq}`,
  created_at: '2026-10-03T10:00:00.000000',
  created_by_name: 'Ana',
  source: BillSource.PHOTO,
  ...over,
});

const opts = { dateToleranceDays: 0, limit: 5 };
const matches = (p: DuplicateProbe, rows: CandidateRow[], o = opts) =>
  rankCandidates(p, rows, o).map((r) => r.match);

describe('rankCandidates', () => {
  it('ranks fiscal over strong over weak', () => {
    const fiscalProbe = {
      ...probe,
      fiscal_register_id: 'J4030',
      fiscal_receipt_number: '0042',
    };
    const weak = row({ market_name: 'Other' });
    const strong = row();
    const fiscal = row({
      amount: 55,
      fiscal_register_id: 'J4030',
      fiscal_receipt_number: '0042',
    });
    const ranked = rankCandidates(fiscalProbe, [weak, strong, fiscal], opts);
    expect(ranked.map((r) => r.match)).toEqual(['fiscal', 'strong', 'weak']);
    expect(ranked[0]?.row.id).toBe(fiscal.id);
  });

  it('never matches different receipt numbers on the same register', () => {
    const p = {
      ...probe,
      fiscal_register_id: 'J4030',
      fiscal_receipt_number: '0042',
    };
    const r = row({
      fiscal_register_id: 'J4030',
      fiscal_receipt_number: '0043',
    });
    expect(matches(p, [r])).toEqual([]);
  });

  it('compares fiscal ids trimmed and case-insensitive', () => {
    const p = {
      ...probe,
      amount: 1,
      fiscal_register_id: ' J4030 ',
      fiscal_receipt_number: '0042',
    };
    const r = row({
      amount: 2,
      fiscal_register_id: 'j4030',
      fiscal_receipt_number: ' 0042',
    });
    expect(matches(p, [r])).toEqual(['fiscal']);
  });

  it('treats blank fiscal ids as null', () => {
    const p = {
      ...probe,
      fiscal_register_id: ' ',
      fiscal_receipt_number: ' ',
    };
    const r = row({
      amount: 2,
      fiscal_register_id: ' ',
      fiscal_receipt_number: ' ',
    });
    expect(matches(p, [r])).toEqual([]);
  });

  it('matches 10.50 and 10.5', () => {
    expect(
      matches({ ...probe, amount: 10.5, market_name: null }, [
        row({ amount: Number('10.50'), market_name: null }),
      ]),
    ).toEqual(['weak']);
  });

  it('treats market names case- and space-insensitively', () => {
    expect(
      matches({ ...probe, market_name: 'LINELLA ' }, [
        row({ market_name: 'Linella' }),
      ]),
    ).toEqual(['strong']);
  });

  it('is strong on the same market id', () => {
    expect(
      matches({ ...probe, market_id: 'm1', market_name: 'A' }, [
        row({ market_id: 'm1', market_name: 'B' }),
      ]),
    ).toEqual(['strong']);
  });

  it('is strong on the same purchase_time without a market', () => {
    const p = { ...probe, market_name: null, purchase_time: '14:05' };
    expect(
      matches(p, [row({ market_name: null, purchase_time: '14:05' })]),
    ).toEqual(['strong']);
  });

  it('matches two bills without a currency', () => {
    expect(
      matches({ ...probe, currency: null, market_name: null }, [
        row({ currency: null, market_name: null }),
      ]),
    ).toEqual(['weak']);
  });

  it('does not match different currencies or amounts', () => {
    expect(
      matches(probe, [
        row({ currency: Currency.EUR }),
        row({ currency: null }),
        row({ amount: 100.01 }),
      ]),
    ).toEqual([]);
  });

  it('respects date tolerance', () => {
    const r = row({ bill_date: '2026-10-04', market_name: null });
    const p = { ...probe, market_name: null };
    expect(matches(p, [r])).toEqual([]);
    expect(matches(p, [r], { dateToleranceDays: 1, limit: 5 })).toEqual([
      'weak',
    ]);
  });

  it('orders ties by closest date, then newest created_at', () => {
    const far = row({ bill_date: '2026-10-05', created_at: '2026-10-09' });
    const nearOld = row({ bill_date: '2026-10-04', created_at: '2026-10-01' });
    const nearNew = row({ bill_date: '2026-10-04', created_at: '2026-10-02' });
    const ids = rankCandidates(
      { ...probe, market_name: null },
      [far, nearOld, nearNew].map((r) => ({ ...r, market_name: null })),
      { dateToleranceDays: 2, limit: 5 },
    ).map((r) => r.row.id);
    expect(ids).toEqual([nearNew.id, nearOld.id, far.id]);
  });

  it('caps at limit', () => {
    const rows = [row(), row(), row()];
    expect(
      rankCandidates(probe, rows, { dateToleranceDays: 0, limit: 2 }),
    ).toHaveLength(2);
  });
});

describe('the reasons of rankCandidates', () => {
  const reasonsOf = (
    p: DuplicateProbe,
    r: CandidateRow,
  ): MatchReason[] | undefined => rankCandidates(p, [r], opts)[0]?.reasons;

  it.each<[string, Partial<DuplicateProbe>, Partial<CandidateRow>, string]>([
    ['the same name', {}, { market_name: 'LINELLA ' }, 'same_market'],
    [
      'the same shop',
      { market_id: 'm1' },
      { market_id: 'm1', market_name: 'Renamed' },
      'same_market',
    ],
    ['another name', {}, { market_name: 'Kaufland' }, 'other_market'],
    ['no name', {}, { market_name: null }, 'unknown_market'],
    ['no name read', { market_name: ' ' }, {}, 'unknown_market'],
  ])('names the sum and the shop: %s', (_name, p, r, market) => {
    expect(reasonsOf({ ...probe, ...p }, row(r))).toEqual([
      'same_amount',
      market,
    ]);
  });

  it.each([
    ['sum', { amount: 55 }],
    ['currency', { currency: Currency.EUR }],
  ])('names only the shop of one receipt with another %s', (_name, over) => {
    const receipt = {
      fiscal_register_id: 'J4030',
      fiscal_receipt_number: '0042',
    };
    expect(
      reasonsOf({ ...probe, ...receipt }, row({ ...receipt, ...over })),
    ).toEqual(['same_market']);
  });
});

describe('mergeCandidates', () => {
  const ranked = (over: Partial<RankedCandidate> = {}): RankedCandidate => ({
    row: row(),
    match: 'weak',
    reasons: ['same_amount', 'other_market'],
    distance: 0,
    ...over,
  });

  it('lists a bill once, with the better match and the reasons of the bank', () => {
    const both = row();
    const only = ranked();
    const bank = ranked({
      row: both,
      match: 'strong',
      reasons: ['same_amount', 'same_market'],
    });
    expect(mergeCandidates([ranked({ row: both }), only], [bank], 5)).toEqual([
      bank,
      only,
    ]);
    expect(
      mergeCandidates(
        [ranked({ row: both, match: 'fiscal' })],
        [{ ...bank, match: 'weak' }],
        5,
      ),
    ).toEqual([{ ...bank, match: 'fiscal' }]);
  });

  it('puts a sure bank expense a day away before a doubt of the day', () => {
    const doubt = ranked();
    const sure = ranked({ match: 'strong', distance: 1 });
    expect(mergeCandidates([doubt], [sure], 5)).toEqual([sure, doubt]);
  });

  it('puts the nearest day, then the newest bill first', () => {
    const far = ranked({ distance: 2 });
    const old = ranked({ distance: 1, row: row({ created_at: '2026-10-01' }) });
    const fresh = ranked({
      distance: 1,
      row: row({ created_at: '2026-10-02' }),
    });
    expect(mergeCandidates([far, old], [fresh], 5)).toEqual([fresh, old, far]);
  });

  it('cuts after merging', () => {
    const sure = ranked({ match: 'strong' });
    expect(mergeCandidates([ranked(), ranked()], [sure], 1)).toEqual([sure]);
  });
});
