import { BillPhotoService } from './bill-photo.service';
import type { BillAiOrchestrator } from './bill-ai.orchestrator';
import type { EntityRepository } from '@mikro-orm/core';
import type { SubCategory } from '../../entities/sub-category.entity';
import type { Category } from '../../entities/category.entity';
import { defined } from '../../common/testing/defined';
import type { ParsedBillItemResponseDto } from './dto/parsed-bill-response.dto';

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

  function makeRepo<T extends object = SubCategory>(
    found: unknown[],
  ): EntityRepository<T> {
    return {
      find: jest.fn().mockResolvedValue(found),
    } as never;
  }

  /** The household's categories: by default those of its sub-categories. */
  function catRepoFor(
    subRepo: EntityRepository<SubCategory>,
  ): EntityRepository<Category> {
    return {
      find: jest.fn(async () => {
        const subs = (await subRepo.find({})) as unknown as {
          category: { id: string };
        }[];
        return [
          ...new Map(subs.map((x) => [x.category.id, x.category])).values(),
        ];
      }),
    } as unknown as EntityRepository<Category>;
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
          sub_category_id: 1,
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
          sub_category_id: 2,
          category_confidence: 0.9,
        },
      ],
    };
    const svc = new BillPhotoService(
      makeOrchestrator({ bill }),
      makeRepo(makeSubs()),
      catRepoFor(makeRepo(makeSubs())),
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

  it('answers the entity id, never the number the model used (HAN-57)', async () => {
    const bill = {
      market_name: null,
      bill_date: null,
      currency: null,
      total_amount: null,
      items: [
        {
          name: 'MILK',
          quantity: 1,
          unit: 'piece',
          weight_kg: null,
          price_per_kg: null,
          final_price: 1,
          sub_category_id: 2,
          category_confidence: 0.9,
        },
      ],
    };
    const svc = new BillPhotoService(
      makeOrchestrator({ bill }),
      makeRepo(makeSubs()),
      catRepoFor(makeRepo(makeSubs())),
    );
    const { parsed } = await svc.parseAndCategorize(
      Buffer.from('x'),
      'image/png',
      HOUSEHOLD_ID,
      USER_ID,
    );
    const item = defined(parsed.items[0]);
    expect(item.sub_category?.id).toBe('sub-b');
    expect(item.category?.id).toBe('cat-b');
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
    const line = (name: string, sub: number | null): object => ({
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
          items: [line('BUN', 1), line('MILK', 2), line('X', null)],
        },
      }),
      repo,
      catRepoFor(repo),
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
      catRepoFor(makeRepo(makeSubs())),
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
          sub_category_id: 99,
          category_confidence: 0.8,
        },
      ],
    };
    const svc = new BillPhotoService(
      makeOrchestrator({ bill }),
      makeRepo(makeSubs()),
      catRepoFor(makeRepo(makeSubs())),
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
          sub_category_id: 1,
          category_confidence: null,
          category_reasoning: null,
        },
      ],
    };
    const svc = new BillPhotoService(
      makeOrchestrator({ bill }),
      makeRepo(makeSubs()),
      catRepoFor(makeRepo(makeSubs())),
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
      const svc = new BillPhotoService(
        orchestrator,
        makeRepo([...subs]),
        catRepoFor(makeRepo([...subs])),
      );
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
        catRepoFor(makeRepo(subs)),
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
        catRepoFor(makeRepo(subs)),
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

    const svc = new BillPhotoService(orchestrator, repo, catRepoFor(repo));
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
    const svc = new BillPhotoService(
      orchestrator,
      makeRepo(subs),
      catRepoFor(makeRepo(subs)),
    );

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
      {
        subcategories: [
          { n: 1, category: 'Bread', sub: 'bun' },
          { n: 2, category: 'Dairy', sub: 'milk' },
        ],
        categories: [
          { n: 3, category: 'Bread' },
          { n: 4, category: 'Dairy' },
        ],
      },
    );
  });

  describe('category without a sub-category (HAN-96)', () => {
    const CATS = [
      { id: 'cat-a', name: 'Bread', group: null },
      { id: 'cat-b', name: 'Dairy', group: null },
      { id: 'cat-c', name: 'Snacks', group: null },
    ];

    function line(fields: Record<string, unknown>): object {
      return {
        name: 'X',
        quantity: 1,
        unit: 'piece',
        weight_kg: null,
        price_per_kg: null,
        final_price: 1,
        sub_category_id: null,
        category_id: null,
        category_confidence: 0.7,
        ...fields,
      };
    }

    function billOf(...items: object[]): object {
      return {
        is_receipt: true,
        market_name: null,
        bill_date: null,
        currency: null,
        total_amount: 1,
        items,
      };
    }

    async function parse(
      bill: unknown,
      subs: unknown[] = makeSubs(),
      cats: unknown[] = CATS,
    ): Promise<{
      orchestrator: BillAiOrchestrator;
      item: ParsedBillItemResponseDto;
    }> {
      const orchestrator = makeOrchestrator({ bill, parseOnlyResult: bill });
      const svc = new BillPhotoService(
        orchestrator,
        makeRepo(subs),
        makeRepo<Category>(cats),
      );
      const { parsed } = await svc.parseAndCategorize(
        Buffer.from('x'),
        'image/png',
        HOUSEHOLD_ID,
        USER_ID,
      );
      return { orchestrator, item: defined(parsed.items[0]) };
    }

    it('sends categories, including ones without sub-categories, to the model', async () => {
      const { orchestrator } = await parse(billOf(line({})));
      expect(
        jest.mocked(orchestrator.parseAndCategorize).mock.calls[0]?.[3]
          ?.categories,
      ).toEqual([
        { n: 3, category: 'Bread' },
        { n: 4, category: 'Dairy' },
        { n: 5, category: 'Snacks' },
      ]);
    });

    it('keeps the category when the sub-category is unclear', async () => {
      const { item } = await parse(billOf(line({ category_id: 5 })));
      expect(item.sub_category).toBeNull();
      expect(item.category).toEqual({ id: 'cat-c', name: 'Snacks' });
      expect(item.category_confidence).toBe(0.7);
      expect(item.group).toBeNull();
    });

    it("takes the category of a known sub-category over the model's category_id", async () => {
      const { item } = await parse(
        billOf(line({ sub_category_id: 1, category_id: 4 })),
      );
      expect(item.category).toEqual({ id: 'cat-a', name: 'Bread' });
    });

    it('falls back to the category when the sub-category id is unknown', async () => {
      const { item } = await parse(
        billOf(line({ sub_category_id: 99, category_id: 4 })),
      );
      expect(item.sub_category).toBeNull();
      expect(item.category?.id).toBe('cat-b');
    });

    it('drops a category id not in the household list', async () => {
      const { item } = await parse(billOf(line({ category_id: 99 })));
      expect(item.category).toBeNull();
      expect(item.group).toBeNull();
    });

    it('categorizes when the household has categories but no sub-categories', async () => {
      const { orchestrator, item } = await parse(
        billOf(line({ category_id: 1 })),
        [],
        [CATS[2]],
      );
      expect(orchestrator.parseAndCategorize).toHaveBeenCalled();
      expect(orchestrator.parseOnly).not.toHaveBeenCalled();
      expect(item.category?.id).toBe('cat-c');
    });

    it('parses only when the household has no categories', async () => {
      const { orchestrator } = await parse(billOf(line({})), [], []);
      expect(orchestrator.parseOnly).toHaveBeenCalled();
      expect(orchestrator.parseAndCategorize).not.toHaveBeenCalled();
    });

    it('answers the group of a category-only line', async () => {
      const { item } = await parse(
        billOf(line({ category_id: 1 })),
        [],
        [
          {
            id: 'cat-g',
            name: 'Cheese',
            group: { id: 'grp-a', name: 'Food', deleted_at: undefined },
          },
        ],
      );
      expect(item.group).toEqual({ id: 'grp-a', name: 'Food', manual: false });
    });
  });
});
