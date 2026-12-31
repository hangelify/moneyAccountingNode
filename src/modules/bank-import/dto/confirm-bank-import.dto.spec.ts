import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError } from 'class-validator';
import { ConfirmBankImportDto } from './confirm-bank-import.dto';

type Row = Record<string, unknown>;

const decision = (over: Row = {}): Row => ({
  transaction_id: randomUUID(),
  action: 'create',
  ...over,
});

const part = (over: Row = {}): Row => ({
  category_id: randomUUID(),
  amount: 1.5,
  ...over,
});

const build = (body: Row): ConfirmBankImportDto =>
  plainToInstance(ConfirmBankImportDto, body);

/** `path.constraint` of every error, nested ones included. */
function failures(errors: ValidationError[], prefix = ''): string[] {
  return errors.flatMap((e) => {
    const path = `${prefix}${e.property}`;
    return [
      ...Object.keys(e.constraints ?? {}).map((c) => `${path}.${c}`),
      ...failures(e.children ?? [], `${path}.`),
    ];
  });
}

const failuresOf = (body: Row): string[] =>
  failures(
    validateSync(build(body), { whitelist: true, forbidNonWhitelisted: true }),
  );

const decisionFailures = (over: Row): string[] =>
  failuresOf({ decisions: [decision(over)] });

const splitOf = (length: number): Row[] => Array.from({ length }, () => part());

describe('ConfirmBankImportDto', () => {
  it('accepts no decisions', () => {
    expect(failuresOf({ decisions: [] })).toEqual([]);
  });

  it.each(['create', 'skip', 'restore', 'link'])(
    'accepts %s alone',
    (action) => {
      expect(decisionFailures({ action })).toEqual([]);
    },
  );

  it('accepts every field', () => {
    expect(
      decisionFailures({
        action: 'restore',
        category_id: randomUUID(),
        sub_category_id: randomUUID(),
        group_id: randomUUID(),
        name: 'Аренда',
        remember_category: false,
      }),
    ).toEqual([]);
    expect(decisionFailures({ split: splitOf(2) })).toEqual([]);
    expect(decisionFailures({ split: splitOf(20) })).toEqual([]);
    expect(
      failuresOf({ decisions: Array.from({ length: 5000 }, () => decision()) }),
    ).toEqual([]);
  });

  it('refuses a missing or too long list', () => {
    expect(failuresOf({})).toContain('decisions.isArray');
    expect(
      failuresOf({ decisions: Array.from({ length: 5001 }, () => decision()) }),
    ).toEqual(['decisions.arrayMaxSize']);
  });

  it.each<[string, Row, string]>([
    ['a bad id', { transaction_id: 'x' }, 'transaction_id.isUuid'],
    ['a bad category', { category_id: 'x' }, 'category_id.isUuid'],
    ['a bad sub-category', { sub_category_id: 1 }, 'sub_category_id.isUuid'],
    ['a bad group', { group_id: '' }, 'group_id.isUuid'],
    ['an unknown action', { action: 'merge' }, 'action.isEnum'],
    ['a bad refused bill', { refused_bill_id: 'x' }, 'refused_bill_id.isUuid'],
    ['an unknown main', { action: 'link', main: 'x' }, 'main.isEnum'],
    ['a bad bill', { action: 'link', bill_id: 'x' }, 'bill_id.isUuid'],
    ['no action', { action: undefined }, 'action.isEnum'],
    ['1 part', { split: splitOf(1) }, 'split.arrayMinSize'],
    ['21 parts', { split: splitOf(21) }, 'split.arrayMaxSize'],
    [
      'a part without a target',
      { split: [part(), part({ category_id: undefined })] },
      'split.1.sub_category_id.isDefined',
    ],
    [
      'a part of 0',
      { split: [part(), part({ amount: 0 })] },
      'split.1.amount.isPositive',
    ],
    [
      'a part of 1.234',
      { split: [part(), part({ amount: 1.234 })] },
      'split.1.amount.maxDecimalPlaces',
    ],
    [
      'a note of a part',
      { split: [part(), part({ note: 'milk' })] },
      'split.1.note.whitelistValidation',
    ],
    ['a name of spaces', { name: '  ' }, 'name.isLength'],
    ['a long name', { name: 'x'.repeat(256) }, 'name.isLength'],
    [
      'remember_category in words',
      { remember_category: 'yes' },
      'remember_category.isBoolean',
    ],
    ['no_category in words', { no_category: 'yes' }, 'no_category.isBoolean'],
  ])('refuses %s', (_name, over, failure) => {
    expect(decisionFailures(over)).toContain(`decisions.0.${failure}`);
  });

  it.each([true, false, null])('accepts no_category %s', (no_category) => {
    expect(decisionFailures({ no_category })).toEqual([]);
  });

  it.each([undefined, null, 'bill', 'bank'])(
    'accepts the bill of a link with main %s',
    (main) => {
      const over = { action: 'link', bill_id: randomUUID(), main };
      expect(decisionFailures(over)).toEqual([]);
    },
  );

  it('trims a name', () => {
    const dto = build({ decisions: [decision({ name: ' Аренда ' })] });
    expect(dto.decisions[0]?.name).toBe('Аренда');
  });

  it('takes null in an optional field', () => {
    expect(
      decisionFailures({
        category_id: null,
        sub_category_id: null,
        group_id: null,
        split: null,
        name: null,
        bill_id: null,
        refused_bill_id: null,
        remember_category: null,
      }),
    ).toEqual([]);
  });

  describe('shops (HAN-297)', () => {
    const shop = (over: Row = {}): Row => ({
      transaction_id: randomUUID(),
      market_id: randomUUID(),
      ...over,
    });
    const shopFailures = (shops: unknown): string[] =>
      failuresOf({ decisions: [], shops });

    it.each([
      ['none', undefined],
      ['null', null],
      ['an empty list', []],
      ['5000', Array.from({ length: 5000 }, () => shop())],
    ])('accepts %s', (_name, shops) => {
      expect(shopFailures(shops)).toEqual([]);
    });

    it.each<[string, unknown, string]>([
      [
        '5001',
        Array.from({ length: 5001 }, () => shop()),
        'shops.arrayMaxSize',
      ],
      [
        'a bad row',
        [shop({ transaction_id: 'x' })],
        'shops.0.transaction_id.isUuid',
      ],
      ['a bad market', [shop({ market_id: null })], 'shops.0.market_id.isUuid'],
      [
        'an unknown field',
        [shop({ name: 'Linella' })],
        'shops.0.name.whitelistValidation',
      ],
    ])('refuses %s', (_name, shops, failure) => {
      expect(shopFailures(shops)).toEqual([failure]);
    });
  });
});
