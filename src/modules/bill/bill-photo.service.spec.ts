import { BillPhotoService } from './bill-photo.service';
import type { BillAiOrchestrator } from './bill-ai.orchestrator';
import type { EntityRepository } from '@mikro-orm/core';
import type { SubCategory } from '../../entities/sub-category.entity';
import { defined } from '../../common/testing/defined';

describe('BillPhotoService', () => {
  const USER_ID = 'user-1';
  const HOUSEHOLD_ID = 'household-1';

  function makeSubs() {
    return [
      { id: 'sub-a', name: 'bun', category: { id: 'cat-a', name: 'Bread' } },
      { id: 'sub-b', name: 'milk', category: { id: 'cat-b', name: 'Dairy' } },
    ];
  }

  function makeOrchestrator(opts: {
    bill?: unknown;
    parseOnlyResult?: unknown;
  }): BillAiOrchestrator {
    return {
      parseAndCategorize: jest
        .fn()
        .mockResolvedValue({ data: opts.bill, requestId: 'req-cat' }),
      parseOnly: jest
        .fn()
        .mockResolvedValue({ data: opts.parseOnlyResult, requestId: 'req-p' }),
    } as never;
  }

  function makeRepo(found: unknown[]): EntityRepository<SubCategory> {
    return {
      find: jest.fn().mockResolvedValue(found),
    } as never;
  }

  it('merges parsed + categorized into a single item list with sub_category names', async () => {
    const bill = {
      market_name: 'Lidl',
      bill_date: '2026-05-07',
      currency: 'EUR',
      total_amount: 3.5,
      items: [
        {
          name: 'BREAD',
          quantity: 1,
          unit: 'piece',
          weight_kg: null,
          price_per_kg: null,
          final_price: 1.2,
          sub_category_id: 'sub-a',
          category_confidence: 0.95,
          category_reasoning: 'bread',
        },
        {
          name: 'MILK',
          quantity: 1,
          unit: 'piece',
          weight_kg: null,
          price_per_kg: null,
          final_price: 2.3,
          sub_category_id: 'sub-b',
          category_confidence: 0.9,
        },
      ],
    };
    const svc = new BillPhotoService(
      makeOrchestrator({ bill }),
      makeRepo(makeSubs()),
    );
    const { parsed: res } = await svc.parseAndCategorize(
      Buffer.from('x'),
      'image/png',
      HOUSEHOLD_ID,
      USER_ID,
    );
    expect(res.items).toHaveLength(2);
    expect(res).not.toHaveProperty('raw_extracted_text');
    expect(res.items[0]?.sub_category).toEqual({
      id: 'sub-a',
      name: 'bun',
      category_name: 'Bread',
    });
    expect(res.items[0]?.category).toEqual({ id: 'cat-a', name: 'Bread' });
    expect(res.items[0]?.category_confidence).toBe(0.95);
    expect(res.items[0]?.category_reasoning).toBe('bread');
    expect(res.items[1]?.sub_category).toEqual({
      id: 'sub-b',
      name: 'milk',
      category_name: 'Dairy',
    });
  });

  it('answers the group of the category as a non-manual group (HAN-201)', async () => {
    const subs = [
      {
        id: 'sub-a',
        name: 'bun',
        category: {
          id: 'cat-a',
          name: 'Bread',
          group: { id: 'grp-a', name: 'Food', deleted_at: undefined },
        },
      },
      {
        id: 'sub-b',
        name: 'milk',
        category: {
          id: 'cat-b',
          name: 'Dairy',
          group: { id: 'grp-b', name: 'Gone', deleted_at: new Date() },
        },
      },
    ];
    const line = (name: string, sub: string | null): object => ({
      name,
      quantity: 1,
      unit: 'piece',
      weight_kg: null,
      price_per_kg: null,
      final_price: 1,
      sub_category_id: sub,
      category_confidence: 0.9,
    });
    const repo = makeRepo(subs);
    const svc = new BillPhotoService(
      makeOrchestrator({
        bill: {
          market_name: null,
          bill_date: null,
          currency: null,
          total_amount: 3,
          items: [line('BUN', 'sub-a'), line('MILK', 'sub-b'), line('X', null)],
        },
      }),
      repo,
    );
    const { parsed: res } = await svc.parseAndCategorize(
      Buffer.from('x'),
      'image/png',
      HOUSEHOLD_ID,
      USER_ID,
    );
    expect(res.items.map((i) => i.group)).toEqual([
      { id: 'grp-a', name: 'Food', manual: false },
      null,
      null,
    ]);
    expect(repo.find).toHaveBeenCalledWith(expect.anything(), {
      populate: ['category.group'],
    });
  });

  it('sets sub_category null when AI returned null sub_category_id', async () => {
    const bill = {
      market_name: null,
      bill_date: null,
      currency: null,
      total_amount: null,
      items: [
        {
          name: 'UNKNOWN',
          quantity: 1,
          unit: 'piece',
          weight_kg: null,
          price_per_kg: null,
          final_price: 1,
          sub_category_id: null,
          category_confidence: 0.1,
        },
      ],
    };
    const svc = new BillPhotoService(
      makeOrchestrator({ bill }),
      makeRepo(makeSubs()),
    );
    const { parsed: res } = await svc.parseAndCategorize(
      Buffer.from('x'),
      'image/png',
      HOUSEHOLD_ID,
      USER_ID,
    );
    expect(defined(res.items[0]).sub_category).toBeNull();
    expect(defined(res.items[0]).category).toBeNull();
    expect(res.items[0]?.category_confidence).toBe(0.1);
  });

  it('defensively sets sub_category null when AI returned an unrecognised id (hallucination)', async () => {
    const bill = {
      market_name: null,
      bill_date: null,
      currency: null,
      total_amount: null,
      items: [
        {
          name: 'X',
          quantity: 1,
          unit: 'piece',
          weight_kg: null,
          price_per_kg: null,
          final_price: 1,
          sub_category_id: 'ghost-id',
          category_confidence: 0.8,
        },
      ],
    };
    const svc = new BillPhotoService(
      makeOrchestrator({ bill }),
      makeRepo(makeSubs()),
    );
    const { parsed: res } = await svc.parseAndCategorize(
      Buffer.from('x'),
      'image/png',
      HOUSEHOLD_ID,
      USER_ID,
    );
    expect(defined(res.items[0]).sub_category).toBeNull();
  });

  it('reports a confidence the schema dropped as 0', async () => {
    const bill = {
      market_name: null,
      bill_date: null,
      currency: null,
      total_amount: null,
      items: [
        {
          name: 'X',
          quantity: 1,
          unit: 'piece',
          weight_kg: null,
          price_per_kg: null,
          final_price: 1,
          sub_category_id: 'sub-a',
          category_confidence: null,
          category_reasoning: null,
        },
      ],
    };
    const svc = new BillPhotoService(
      makeOrchestrator({ bill }),
      makeRepo(makeSubs()),
    );
    const { parsed: res } = await svc.parseAndCategorize(
      Buffer.from('x'),
      'image/png',
      HOUSEHOLD_ID,
      USER_ID,
    );
    expect(res.items[0]?.category_confidence).toBe(0);
    expect(defined(res.items[0]).category_reasoning).toBeUndefined();
  });

  it.each([
    ['categorizing', makeSubs(), 'parseAndCategorize'],
    ['parse-only', [], 'parseOnly'],
  ] as const)(
    'runs the AI call on behalf of the user and household (%s)',
    async (_mode, subs, method) => {
      const empty = { market_name: null, bill_date: null, items: [] };
      const orchestrator = makeOrchestrator({
        bill: empty,
        parseOnlyResult: empty,
      });
      const svc = new BillPhotoService(orchestrator, makeRepo([...subs]));
      await svc.parseAndCategorize(
        Buffer.from('x'),
        'image/png',
        HOUSEHOLD_ID,
        USER_ID,
      );
      const call = jest.mocked(orchestrator[method]).mock.calls[0];
      expect(call?.[2]).toEqual({
        userId: USER_ID,
        householdId: HOUSEHOLD_ID,
      });
    },
  );

  it.each([
    ['categorizing', makeSubs(), 'req-cat'],
    ['parse-only', [], 'req-p'],
  ])(
    'returns the AI request id (%s)',
    async (_mode, subs, expectedRequestId) => {
      const empty = {
        market_name: null,
        bill_date: null,
        currency: null,
        total_amount: null,
        items: [],
      };
      const svc = new BillPhotoService(
        makeOrchestrator({ bill: empty, parseOnlyResult: empty }),
        makeRepo(subs),
      );
      const { requestId } = await svc.parseAndCategorize(
        Buffer.from('x'),
        'image/png',
        HOUSEHOLD_ID,
        USER_ID,
      );
      expect(requestId).toBe(expectedRequestId);
    },
  );

  describe.each([
    ['categorizing', makeSubs()],
    ['parse-only', []],
  ])('receipt verdict (%s)', (_mode, subs) => {
    const item = {
      name: 'BREAD',
      quantity: 1,
      unit: 'piece',
      weight_kg: null,
      price_per_kg: null,
      final_price: 1.2,
      sub_category_id: null,
      category_confidence: null,
      category_reasoning: null,
    };
    const base = {
      market_name: 'Lidl',
      bill_date: null,
      currency: null,
      total_amount: 1.2,
    };

    async function verdict(bill: unknown) {
      const svc = new BillPhotoService(
        makeOrchestrator({ bill, parseOnlyResult: bill }),
        makeRepo(subs),
      );
      const res = await svc.parseAndCategorize(
        Buffer.from('x'),
        'image/png',
        HOUSEHOLD_ID,
        USER_ID,
      );
      return res.isReceipt;
    }

    it('accepts a receipt with items', async () => {
      await expect(
        verdict({ ...base, is_receipt: true, items: [item] }),
      ).resolves.toBe(true);
    });

    it('rejects a photo the model says is not a receipt', async () => {
      await expect(
        verdict({ ...base, is_receipt: false, items: [item] }),
      ).resolves.toBe(false);
    });

    it('rejects a receipt with no recognized items', async () => {
      await expect(
        verdict({ ...base, is_receipt: true, items: [] }),
      ).resolves.toBe(false);
    });
  });

  it('short-circuits: when user has zero subcategories, skips categorizer call and returns null sub_category for every item', async () => {
    const parseOnlyResult = {
      market_name: null,
      bill_date: null,
      currency: null,
      total_amount: null,
      items: [
        {
          name: 'A',
          quantity: 1,
          unit: 'piece',
          weight_kg: null,
          price_per_kg: null,
          final_price: 1,
        },
        {
          name: 'B',
          quantity: 1,
          unit: 'piece',
          weight_kg: null,
          price_per_kg: null,
          final_price: 2,
        },
      ],
    };
    const orchestrator = makeOrchestrator({ parseOnlyResult });
    const repo = makeRepo([]);

    const svc = new BillPhotoService(orchestrator, repo);
    const { parsed: res } = await svc.parseAndCategorize(
      Buffer.from('x'),
      'image/png',
      HOUSEHOLD_ID,
      USER_ID,
    );

    expect(
      (orchestrator as unknown as { parseOnly: jest.Mock }).parseOnly,
    ).toHaveBeenCalledTimes(1);
    expect(
      (orchestrator as unknown as { parseAndCategorize: jest.Mock })
        .parseAndCategorize,
    ).not.toHaveBeenCalled();
    expect(
      res.items.every(
        (i) =>
          i.sub_category === null &&
          i.category === null &&
          i.category_confidence === 0,
      ),
    ).toBe(true);
    expect(res).not.toHaveProperty('raw_extracted_text');
  });

  it('passes subcategory info derived from fetched subs to the orchestrator', async () => {
    const subs = makeSubs();
    const orchestrator = makeOrchestrator({
      bill: {
        market_name: null,
        bill_date: null,
        currency: null,
        total_amount: null,
        items: [],
      },
    });
    const svc = new BillPhotoService(orchestrator, makeRepo(subs));

    await svc.parseAndCategorize(
      Buffer.from('x'),
      'image/png',
      HOUSEHOLD_ID,
      USER_ID,
    );

    expect(
      (orchestrator as unknown as { parseAndCategorize: jest.Mock })
        .parseAndCategorize,
    ).toHaveBeenCalledWith(
      expect.any(Buffer),
      'image/png',
      { userId: USER_ID, householdId: HOUSEHOLD_ID },
      [
        { id: 'sub-a', category_name: 'Bread', sub_category_name: 'bun' },
        { id: 'sub-b', category_name: 'Dairy', sub_category_name: 'milk' },
      ],
    );
  });
});
