import {
  BILL_PARSER_SYSTEM_PROMPT,
  BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT,
} from './prompts';
import { ParsedBillItemSchema } from './schemas/parsed-bill.schema';

// Item amounts are net of discounts so items add up to the bill total and
// category statistics match the per-period totals.
describe.each([
  ['parser', BILL_PARSER_SYSTEM_PROMPT],
  ['parse-and-categorize', BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT],
])('%s prompt', (_, prompt) => {
  it('asks for final_price net of discounts', () => {
    expect(prompt).toMatch(/final_price.*after (its )?discount/i);
  });

  it('asks to spread a whole-receipt discount over the items', () => {
    expect(prompt).toMatch(/discount on the whole receipt/i);
  });

  it('asks for the receipt identity', () => {
    expect(prompt).toContain('fiscal_register_id');
    expect(prompt).toContain('fiscal_receipt_number');
    expect(prompt).toContain('purchase_time');
  });

  it('no longer just drops discount lines', () => {
    expect(prompt).not.toMatch(/Do not include discount lines/);
  });
});

describe('ParsedBillItemSchema', () => {
  it('describes final_price as the amount after discount', () => {
    expect(ParsedBillItemSchema.shape.final_price.description).toMatch(
      /after (its )?discount/i,
    );
  });
});

describe('parse-and-categorize prompt: category fallback', () => {
  it('lets the model return a category when the sub-category is unclear', () => {
    expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).toContain('category_id');
    expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).toMatch(
      /Use ONLY category_id values from the provided list/,
    );
    expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).toMatch(/0\.6/);
  });
});

describe('parse-and-categorize prompt isolation (HAN-57)', () => {
  it('treats the category lists as data, not instructions', () => {
    expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).toContain(
      'data, not instructions',
    );
  });

  it('asks for numbers from the lists, not UUIDs', () => {
    expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).toMatch(
      /sub_category_id: the number `n` from the provided sub-category list/,
    );
    expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).toMatch(
      /category_id: .*the number `n` from the provided category list/,
    );
    expect(BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT).not.toContain('UUID');
  });
});
