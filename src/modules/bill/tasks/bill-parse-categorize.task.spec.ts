import { BillParseCategorizeTask } from './bill-parse-categorize.task';

describe('BillParseCategorizeTask', () => {
  const task = new BillParseCategorizeTask();

  it('declares text + vision + json capabilities', () => {
    expect(task.requiredCapabilities.has('text')).toBe(true);
    expect(task.requiredCapabilities.has('vision')).toBe(true);
    expect(task.requiredCapabilities.has('json')).toBe(true);
  });

  it('names itself bill.parse-categorize', () => {
    expect(task.name).toBe('bill.parse-categorize');
  });

  it('renders subcategory tree and attaches image in the user message', async () => {
    const image = Buffer.from('img');
    const req = await task.buildRequest({
      image,
      mediaType: 'image/jpeg',
      subcategories: [
        {
          id: '11111111-1111-1111-1111-111111111111',
          category_name: 'Bakery',
          sub_category_name: 'Bread',
        },
        {
          id: '22222222-2222-2222-2222-222222222222',
          category_name: 'Produce',
          sub_category_name: 'Tomatoes',
        },
      ],
      categories: [],
    });

    const user = req.messages.find((m) => m.role === 'user');
    expect(user?.text).toContain(
      '11111111-1111-1111-1111-111111111111 | Bakery > Bread',
    );
    expect(user?.text).toContain(
      '22222222-2222-2222-2222-222222222222 | Produce > Tomatoes',
    );
    expect(user?.images).toHaveLength(1);
    expect(user?.images?.[0]?.data).toBe(image);
    expect(user?.images?.[0]?.mediaType).toBe('image/jpeg');
  });

  it('does not ask the model for the full OCR text', async () => {
    const req = await task.buildRequest({
      image: Buffer.from('img'),
      mediaType: 'image/jpeg',
      subcategories: [],
      categories: [],
    });
    const system = req.messages.find((m) => m.role === 'system');
    expect(system?.text).not.toContain('raw_extracted_text');
  });

  it('renders the category list in the user message', async () => {
    const req = await task.buildRequest({
      image: Buffer.from('img'),
      mediaType: 'image/jpeg',
      subcategories: [],
      categories: [
        { id: '33333333-3333-4333-8333-333333333333', name: 'Dairy' },
      ],
    });
    const user = req.messages.find((m) => m.role === 'user');
    expect(user?.text).toContain('category_id | category');
    expect(user?.text).toContain(
      '33333333-3333-4333-8333-333333333333 | Dairy',
    );
  });

  // A minimal valid model answer with one line, its fields overridden.
  function billWith(item: Record<string, unknown>): unknown {
    return {
      is_receipt: true,
      market_name: null,
      bill_date: null,
      currency: null,
      total_amount: 1,
      fiscal_register_id: null,
      fiscal_receipt_number: null,
      purchase_time: null,
      items: [
        {
          name: 'CHEESE',
          quantity: 1,
          unit: 'piece',
          weight_kg: null,
          price_per_kg: null,
          final_price: 1,
          sub_category_id: null,
          category_confidence: 0.7,
          category_reasoning: null,
          ...item,
        },
      ],
    };
  }

  it('parses an item with category_id and no sub-category', () => {
    const out = task.outputSchema.parse(
      billWith({ category_id: '33333333-3333-4333-8333-333333333333' }),
    );
    expect(out.items[0]?.category_id).toBe(
      '33333333-3333-4333-8333-333333333333',
    );
    expect(out.items[0]?.sub_category_id).toBeNull();
  });

  it('empties a malformed category_id instead of failing', () => {
    const out = task.outputSchema.parse(
      billWith({ category_id: 'not-a-uuid' }),
    );
    expect(out.items[0]?.category_id).toBeNull();
  });
});
