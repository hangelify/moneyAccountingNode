import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync, ValidationError } from 'class-validator';
import {
  ManualBatchDto,
  MAX_MANUAL_BATCH_ROWS,
  MAX_MANUAL_PARTS,
} from './manual-batch.dto';

const row = (over: Record<string, unknown> = {}) => ({
  bill_date: '2026-11-09',
  amount: 1.5,
  category_id: randomUUID(),
  ...over,
});

const build = (over: Record<string, unknown> = {}) =>
  plainToInstance(ManualBatchDto, {
    client_batch_id: randomUUID(),
    rows: [row()],
    ...over,
  });

/** `path.constraint` of every error, nested rows included. */
function failures(errors: ValidationError[], prefix = ''): string[] {
  return errors.flatMap((e) => {
    const path = prefix ? `${prefix}.${e.property}` : e.property;
    return [
      ...Object.keys(e.constraints ?? {}).map((c) => `${path}.${c}`),
      ...failures(e.children ?? [], path),
    ];
  });
}

const failuresOf = (over: Record<string, unknown> = {}) =>
  failures(validateSync(build(over)));
const rowFailures = (r: Record<string, unknown>) =>
  failuresOf({ rows: [row(r)] });

describe('ManualBatchDto', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-09T12:00:00Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('accepts a minimal row and every optional field', () => {
    expect(failuresOf()).toEqual([]);
    expect(
      rowFailures({
        sub_category_id: randomUUID(),
        note: 'coffee',
        market_name: 'Kiosk',
        currency: 'EUR',
      }),
    ).toEqual([]);
    expect(rowFailures({ market_id: randomUUID() })).toEqual([]);
  });

  it('allows a date up to tomorrow and no lower bound', () => {
    expect(rowFailures({ bill_date: '2026-11-10' })).toEqual([]);
    expect(rowFailures({ bill_date: '2020-01-01' })).toEqual([]);
    expect(rowFailures({ bill_date: '2026-11-11' })).toEqual([
      'rows.0.bill_date.notAfterTomorrow',
    ]);
    expect(rowFailures({ bill_date: '2026-02-30' })).toContain(
      'rows.0.bill_date.isCalendarDate',
    );
  });

  it('takes 1 to 50 rows', () => {
    expect(failuresOf({ rows: [] })).toEqual(['rows.arrayMinSize']);
    const many = Array.from({ length: MAX_MANUAL_BATCH_ROWS + 1 }, () => row());
    expect(failuresOf({ rows: many })).toEqual(['rows.arrayMaxSize']);
    expect(failuresOf({ rows: many.slice(0, MAX_MANUAL_BATCH_ROWS) })).toEqual(
      [],
    );
  });

  it('wants a positive amount with at most 2 decimals', () => {
    expect(rowFailures({ amount: 0 })).toEqual(['rows.0.amount.isPositive']);
    expect(rowFailures({ amount: -1 })).toEqual(['rows.0.amount.isPositive']);
    expect(rowFailures({ amount: 1.234 })).toEqual([
      'rows.0.amount.maxDecimalPlaces',
    ]);
  });

  it('trims the note and rejects an empty or too long one', () => {
    const dto = build({ rows: [row({ note: ' coffee ' })] });
    expect(dto.rows[0]?.note).toBe('coffee');
    expect(rowFailures({ note: '   ' })).toEqual(['rows.0.note.isLength']);
    expect(rowFailures({ note: 'x'.repeat(256) })).toEqual([
      'rows.0.note.isLength',
    ]);
    expect(rowFailures({ note: 'x'.repeat(255) })).toEqual([]);
  });

  it('trims the market name and rejects an empty one', () => {
    const dto = build({ rows: [row({ market_name: ' Kiosk ' })] });
    expect(dto.rows[0]?.market_name).toBe('Kiosk');
    expect(rowFailures({ market_name: ' ' })).toEqual([
      'rows.0.market_name.isLength',
    ]);
  });

  it('takes a market id or a market name, not both', () => {
    expect(
      rowFailures({ market_id: randomUUID(), market_name: 'Kiosk' }),
    ).toEqual(['rows.0.market_id.notWithMarketName']);
  });

  it('requires a batch key', () => {
    expect(failuresOf({ client_batch_id: 'nope' })).toEqual([
      'client_batch_id.isUuid',
    ]);
  });

  it('rejects an unknown currency', () => {
    expect(rowFailures({ currency: 'XYZ' })).toEqual([
      'rows.0.currency.isEnum',
    ]);
  });
  it('accepts a group alone, a group with a category, and parts', () => {
    expect(
      rowFailures({ category_id: undefined, group_id: randomUUID() }),
    ).toEqual([]);
    expect(rowFailures({ group_id: randomUUID() })).toEqual([]);
    expect(
      rowFailures({ category_id: undefined, sub_category_id: randomUUID() }),
    ).toEqual([]);
    expect(
      rowFailures({
        category_id: undefined,
        amount: 100,
        parts: [
          { group_id: randomUUID(), amount: 27 },
          {
            category_id: randomUUID(),
            group_id: randomUUID(),
            amount: 30,
            note: 'milk',
          },
          { sub_category_id: randomUUID(), amount: 43 },
        ],
      }),
    ).toEqual([]);
  });

  it('needs a target on a row without parts and on each part', () => {
    expect(rowFailures({ category_id: undefined })).toEqual([
      'rows.0.sub_category_id.isDefined',
      'rows.0.sub_category_id.isUuid',
    ]);
    expect(
      rowFailures({
        category_id: undefined,
        parts: [{ amount: 1 }, { group_id: randomUUID(), amount: 0.5 }],
      }),
    ).toEqual([
      'rows.0.parts.0.sub_category_id.isDefined',
      'rows.0.parts.0.sub_category_id.isUuid',
    ]);
  });

  it('refuses a row target together with parts', () => {
    const parts = [
      { group_id: randomUUID(), amount: 1 },
      { group_id: randomUUID(), amount: 0.5 },
    ];
    expect(rowFailures({ parts })).toEqual(['rows.0.category_id.notWithParts']);
    expect(
      rowFailures({ category_id: undefined, group_id: randomUUID(), parts }),
    ).toEqual(['rows.0.group_id.notWithParts']);
    expect(
      rowFailures({
        category_id: undefined,
        sub_category_id: randomUUID(),
        parts,
      }),
    ).toEqual(['rows.0.sub_category_id.notWithParts']);
  });

  it('takes 2 to 20 parts with valid amounts', () => {
    const part = (): { group_id: string; amount: number } => ({
      group_id: randomUUID(),
      amount: 1,
    });
    expect(rowFailures({ category_id: undefined, parts: [part()] })).toEqual([
      'rows.0.parts.arrayMinSize',
    ]);
    expect(
      rowFailures({
        category_id: undefined,
        parts: Array.from({ length: MAX_MANUAL_PARTS + 1 }, part),
      }),
    ).toEqual(['rows.0.parts.arrayMaxSize']);
    expect(
      rowFailures({
        category_id: undefined,
        parts: Array.from({ length: MAX_MANUAL_PARTS }, part),
      }),
    ).toEqual([]);
    expect(
      rowFailures({
        category_id: undefined,
        parts: [part(), { group_id: randomUUID(), amount: 0 }],
      }),
    ).toEqual(['rows.0.parts.1.amount.isPositive']);
    expect(
      rowFailures({
        category_id: undefined,
        parts: [part(), { group_id: 'x', amount: 1 }],
      }),
    ).toEqual(['rows.0.parts.1.group_id.isUuid']);
  });
});
