import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import type { CandidateBill } from '../bill';
import type { KnownShops } from './bank-import-preview';
import type { PlannedLink } from './confirm-plan';
import { LinkMain } from './dto/confirm-bank-import.dto';
import { planLinkNames } from './link-names';

const link = (
  raw_merchant: string,
  market_id: string | null,
  {
    index = 0,
    day = '2026-06-05',
  }: { index?: number | null; day?: string } = {},
): PlannedLink => ({
  row: {
    raw_merchant,
    operation_date: day,
    type: BankTransactionType.EXPENSE,
  } as BankTransaction,
  bill: { id: 'bill', market_id } as CandidateBill,
  index,
  main: LinkMain.BILL,
});

const leadsTo = (name: string, market_id: string): KnownShops =>
  new Map([[name, { market_id, name: 'Known', category: null }]]);

const plan = (
  links: PlannedLink[],
  { shops = new Map() as KnownShops, chosen = [] as string[] } = {},
): ReturnType<typeof planLinkNames> =>
  planLinkNames({
    links,
    shops,
    chosen: new Set(chosen),
    live: new Set(['casa', 'metro']),
  });

const NOTHING = { record: [], move: [] };
const CASA = { marketId: 'casa', name: 'NEA 1' };

describe('planLinkNames', () => {
  it('records an unknown name', () => {
    expect(plan([link('NEA 1', 'casa')])).toEqual({ record: [CASA], move: [] });
  });

  it('moves a name of another market', () => {
    const shops = leadsTo('NEA 1', 'old');
    expect(plan([link('NEA 1', 'casa')], { shops })).toEqual({
      record: [],
      move: [CASA],
    });
  });

  it("leaves a name of the bill's market", () => {
    const shops = leadsTo('NEA 1', 'casa');
    expect(plan([link('NEA 1', 'casa')], { shops })).toEqual(NOTHING);
  });

  it.each<[string, PlannedLink]>([
    ['a link by default', link('NEA 1', 'casa', { index: null })],
    ['a bill without a market', link('NEA 1', null)],
    ['a bill of a deleted market', link('NEA 1', 'deleted')],
    ['a blank text', link(' ', 'casa')],
  ])('remembers nothing for %s', (_name, one) => {
    expect(plan([one])).toEqual(NOTHING);
  });

  it('leaves a chosen shop to its entry', () => {
    expect(plan([link('NEA 1', 'casa')], { chosen: ['name nea'] })).toEqual(
      NOTHING,
    );
  });

  it('takes the latest operation of a shop', () => {
    const early = { day: '2026-06-01' };
    expect(
      plan([link('NEA 1', 'casa'), link('NEA 2', 'metro', early)]),
    ).toEqual({ record: [CASA], move: [] });
  });

  it('takes the lower row of one day', () => {
    expect(plan([link('NEA 2', 'metro'), link('NEA 1', 'casa')])).toEqual({
      record: [CASA],
      move: [],
    });
  });
});
