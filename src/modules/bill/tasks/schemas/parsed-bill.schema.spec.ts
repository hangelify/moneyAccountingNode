import { toProviderJsonSchema } from '../../../ai-gateway';
import { ParsedBillSchema } from './parsed-bill.schema';
import { ParsedAndCategorizedBillSchema } from './parsed-and-categorized-bill.schema';
import { Currency } from '../../../../types/currency.enum';
import { defined } from '../../../../common/testing/defined';

const item = {
  name: 'BREAD',
  quantity: 1,
  unit: 'piece',
  weight_kg: null,
  price_per_kg: null,
  final_price: 1.2,
};

const bill = {
  is_receipt: true,
  market_name: 'Lidl',
  bill_date: '2026-05-07',
  currency: 'EUR',
  total_amount: 23.45,
  items: [item],
};

const categorizedItem = {
  ...item,
  sub_category_id: 3,
  category_id: null,
  category_confidence: 0.9,
  category_reasoning: 'Bread.',
};

describe('ParsedBillSchema', () => {
  it('accepts a realistic receipt shape', () => {
    const r = ParsedBillSchema.parse({
      ...bill,
      items: [
        item,
        {
          name: 'TOMATOES',
          quantity: null,
          unit: 'kg',
          weight_kg: 1.234,
          price_per_kg: 8.99,
          final_price: 11.09,
        },
      ],
    });
    expect(r.items).toHaveLength(2);
    expect(r.currency).toBe(Currency.EUR);
    expect(r.bill_date).toBe('2026-05-07');
  });

  describe('receipt identity', () => {
    it('keeps receipt identity when valid', () => {
      const r = ParsedBillSchema.parse({
        ...bill,
        fiscal_register_id: ' J403001234 ',
        fiscal_receipt_number: '0042',
        purchase_time: '14:05',
      });
      expect(r.fiscal_register_id).toBe('J403001234');
      expect(r.fiscal_receipt_number).toBe('0042');
      expect(r.purchase_time).toBe('14:05');
    });

    it('nulls garbled receipt identity', () => {
      const r = ParsedBillSchema.parse({
        ...bill,
        fiscal_register_id: 'x'.repeat(65),
        fiscal_receipt_number: 42,
        purchase_time: '25:99',
      });
      expect(r.fiscal_register_id).toBeNull();
      expect(r.fiscal_receipt_number).toBeNull();
      expect(r.purchase_time).toBeNull();
      expect(r.items).toHaveLength(1);
    });

    it('nulls identity the model left out', () => {
      const r = ParsedBillSchema.parse(bill);
      expect(r.fiscal_register_id).toBeNull();
      expect(r.fiscal_receipt_number).toBeNull();
      expect(r.purchase_time).toBeNull();
    });
  });

  describe('is_receipt', () => {
    it('keeps the model verdict that the photo is not a receipt', () => {
      const r = ParsedBillSchema.parse({ ...bill, is_receipt: false });
      expect(r.is_receipt).toBe(false);
    });

    it('treats a malformed verdict as a receipt so a paid parse is kept', () => {
      const r = ParsedBillSchema.parse({ ...bill, is_receipt: 'maybe' });
      expect(r.is_receipt).toBe(true);
    });
  });

  describe('currency', () => {
    it.each([
      ['eur', Currency.EUR],
      [' ron ', Currency.RON],
    ])('normalizes %p to %p', (raw, expected) => {
      expect(ParsedBillSchema.parse({ ...bill, currency: raw }).currency).toBe(
        expected,
      );
    });

    it.each(['LEI', 'AUD', 'EURO', '', 42])(
      'falls back to null for %p instead of rejecting the response',
      (raw) => {
        expect(
          ParsedBillSchema.parse({ ...bill, currency: raw }).currency,
        ).toBeNull();
      },
    );
  });

  it.each(['07.05.2026', '2026-02-30', 'yesterday'])(
    'falls back to null for bill_date %p',
    (raw) => {
      expect(
        ParsedBillSchema.parse({ ...bill, bill_date: raw }).bill_date,
      ).toBeNull();
    },
  );

  it('truncates an item name to the 255 chars raw_name holds', () => {
    const r = ParsedBillSchema.parse({
      ...bill,
      items: [{ ...item, name: 'x'.repeat(300) }],
    });
    expect(r.items[0]?.name).toBe('x'.repeat(255));
  });

  it.each([
    ['quantity', 1e12],
    ['quantity', 1.5],
    ['quantity', -1],
    ['weight_kg', 1e7],
    ['price_per_kg', 1e8],
  ])('falls back to null for an out-of-range %s = %p', (field, value) => {
    const r = ParsedBillSchema.parse({
      ...bill,
      items: [{ ...item, [field]: value }],
    });
    expect(defined(r.items[0])[field as keyof typeof item]).toBeNull();
  });

  it('falls back to null for an out-of-range total_amount', () => {
    expect(
      ParsedBillSchema.parse({ ...bill, total_amount: 1e20 }).total_amount,
    ).toBeNull();
  });

  it('keeps a negative line total (discount lines)', () => {
    const r = ParsedBillSchema.parse({
      ...bill,
      items: [{ ...item, final_price: -1.5 }],
    });
    expect(r.items[0]?.final_price).toBe(-1.5);
  });

  it('rejects a final_price beyond the amount column', () => {
    expect(
      ParsedBillSchema.safeParse({
        ...bill,
        items: [{ ...item, final_price: 1e20 }],
      }).success,
    ).toBe(false);
  });

  it('normalizes the unit case and drops an unknown unit', () => {
    const r = ParsedBillSchema.parse({
      ...bill,
      items: [
        { ...item, unit: 'KG' },
        { ...item, unit: 'buc' },
      ],
    });
    expect(r.items.map((i) => i.unit)).toEqual(['kg', null]);
  });
});

describe('ParsedAndCategorizedBillSchema', () => {
  it('accepts a categorized receipt', () => {
    const r = ParsedAndCategorizedBillSchema.parse({
      ...bill,
      items: [categorizedItem],
    });
    expect(r.items[0]).toEqual(categorizedItem);
  });

  it.each([['3'], [3.5], [0], ['3f2504e0-4f89-41d3-9a0c-0305e82c3301']])(
    'nulls the id %p that is not a positive integer',
    (bad) => {
      const r = ParsedAndCategorizedBillSchema.parse({
        ...bill,
        items: [{ ...categorizedItem, sub_category_id: bad, category_id: bad }],
      });
      expect(r.items[0]).toMatchObject({
        sub_category_id: null,
        category_id: null,
      });
    },
  );

  it('nulls doubtful categorization fields instead of failing the response', () => {
    const r = ParsedAndCategorizedBillSchema.parse({
      ...bill,
      items: [
        {
          ...categorizedItem,
          sub_category_id: '3',
          category_confidence: 1.7,
          category_reasoning: 42,
        },
      ],
    });
    expect(r.items[0]).toMatchObject({
      sub_category_id: null,
      category_confidence: null,
      category_reasoning: null,
    });
  });
});

// The provider's JSON Schema is compiled from these zod schemas.
describe.each([
  ['ParsedBillSchema', ParsedBillSchema],
  ['ParsedAndCategorizedBillSchema', ParsedAndCategorizedBillSchema],
])('%s as JSON Schema', (_name, schema) => {
  it('compiles and keeps the currency enum', () => {
    const json = toProviderJsonSchema(schema) as {
      properties: { currency: { anyOf: { enum?: string[] }[] } };
    };
    const currencies = json.properties.currency.anyOf.find((s) => s.enum);
    expect(currencies?.enum).toEqual(Object.values(Currency));
  });

  it('requires the is_receipt verdict', () => {
    const json = toProviderJsonSchema(schema) as { required?: string[] };
    expect(json.required).toContain('is_receipt');
  });

  it('does not ask the model for the full OCR text', () => {
    // It roughly doubled the output tokens and pushed long receipts over
    // the limit; the raw answer is kept in the audit anyway.
    const json = toProviderJsonSchema(schema) as {
      properties: Record<string, unknown>;
    };
    expect(json.properties).not.toHaveProperty('raw_extracted_text');
  });
});
