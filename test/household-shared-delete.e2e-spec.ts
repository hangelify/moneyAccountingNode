import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/core';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  seedAiRequest,
  TestUser,
} from './utils/app';
import type {
  DeleteHouseholdOutcome,
  HouseholdResponseDto,
} from '../src/modules/household';

interface DeleteResult {
  outcome: DeleteHouseholdOutcome;
  transferred_to: string | null;
  copies: { user_id: string; household_id: string }[];
}

// HAN-159: deleting a shared household hands it over or copies it.
describe('Shared household delete (e2e)', () => {
  let app: NestExpressApplication;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const auth = (user: TestUser): string => `Bearer ${user.accessToken}`;
  const sql = <T>(query: string, params: unknown[] = []): Promise<T> =>
    app.get(MikroORM).em.getConnection().execute(query, params) as Promise<T>;

  const userId = async (user: TestUser): Promise<string> => {
    const rows = await sql<{ id: string }[]>(
      'select id from users where email = ?',
      [user.email],
    );
    return rows[0]?.id ?? '';
  };

  async function createHousehold(
    user: TestUser,
    name: string,
  ): Promise<HouseholdResponseDto> {
    const res = await http()
      .post('/households')
      .set('Authorization', auth(user))
      .send({ name })
      .expect(201);
    return res.body as HouseholdResponseDto;
  }

  async function invite(
    owner: TestUser,
    hid: string,
    email: string,
  ): Promise<string> {
    const res = await http()
      .post(`/households/${hid}/invites`)
      .set('Authorization', auth(owner))
      .send({ email })
      .expect(201);
    return (res.body as { token: string }).token;
  }

  /** Invites `invitee` into `hid` (owned by `owner`) and accepts. */
  async function join(
    owner: TestUser,
    hid: string,
    invitee: TestUser,
  ): Promise<void> {
    const token = await invite(owner, hid, invitee.email);
    await http()
      .post('/households/invites/accept')
      .set('Authorization', auth(invitee))
      .send({ token })
      .expect(204);
  }

  const del = (user: TestUser, hid: string): request.Test =>
    http().delete(`/households/${hid}`).set('Authorization', auth(user));

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(() => {
    resetThrottling(app);
  });

  afterAll(async () => {
    await app.close();
  });

  // The membership guard hides deleted households: 403, not 404 (404 only
  // surfaces from the lock when the delete races a concurrent one).
  it('refuses deleting an already deleted household', async () => {
    const owner = await registerUser(app, 'twice-owner');
    const spare = await createHousehold(owner, 'Spare');
    await del(owner, spare.id).expect(200);
    await del(owner, spare.id).expect(403);
  });

  describe('transfer', () => {
    async function sharedWithOne(label: string): Promise<{
      owner: TestUser;
      member: TestUser;
      third: TestUser;
      hid: string;
      token: string;
    }> {
      const owner = await registerUser(app, `${label}-owner`);
      const member = await registerUser(app, `${label}-member`);
      const third = await registerUser(app, `${label}-third`);
      const shared = await createHousehold(owner, 'Shared');
      await join(owner, shared.id, member);
      const token = await invite(owner, shared.id, third.email);
      return { owner, member, third, hid: shared.id, token };
    }

    it('transfers to the only other member', async () => {
      const { owner, member, third, hid, token } =
        await sharedWithOne('transfer');
      const h = `/households/${hid}`;
      const market = await http()
        .post(`${h}/markets`)
        .set('Authorization', auth(member))
        .send({ name: 'Shop' })
        .expect(201);
      const category = await http()
        .post(`${h}/categories`)
        .set('Authorization', auth(member))
        .send({ name: 'Cat' })
        .expect(201);
      const sub = await http()
        .post(`${h}/sub-categories`)
        .set('Authorization', auth(member))
        .send({
          name: 'Sub',
          category_id: (category.body as { id: string }).id,
        })
        .expect(201);
      await http()
        .post(`${h}/bills`)
        .set('Authorization', auth(member))
        .send({
          bill_date: '2026-03-01',
          total_amount: 10,
          market_id: (market.body as { id: string }).id,
          items: [
            {
              sub_category_id: (sub.body as { id: string }).id,
              product_count: 1,
              amount: 10,
            },
          ],
        })
        .expect(201);

      const res = await del(owner, hid).expect(200);
      expect(res.body as DeleteResult).toEqual({
        outcome: 'transferred',
        transferred_to: await userId(member),
        copies: [],
      });

      const got = await http()
        .get(h)
        .set('Authorization', auth(member))
        .expect(200);
      expect(got.body).toMatchObject({ role: 'owner', member_count: 1 });
      // HAN-163: a handed-over household keeps its id and is no copy.
      expect(got.body).toHaveProperty('copied_from', null);
      const list = await http()
        .get('/households')
        .set('Authorization', auth(member))
        .expect(200);
      expect(
        (list.body as { id: string }[]).find((x) => x.id === hid),
      ).toHaveProperty('copied_from', null);
      await http().get(h).set('Authorization', auth(owner)).expect(403);
      const bills = await http()
        .get(`${h}/bills`)
        .set('Authorization', auth(member))
        .expect(200);
      expect((bills.body as { data: unknown[] }).data).toHaveLength(1);
      await http()
        .post('/households/invites/accept')
        .set('Authorization', auth(third))
        .send({ token })
        .expect(410)
        .expect((r) => {
          expect((r.body as { reason: string }).reason).toBe('revoked');
        });
    });

    it('revokes expired pending invites on transfer', async () => {
      const { owner, hid, third } = await sharedWithOne('transfer-exp');
      await sql(
        `update household_invites set expires_at = now() - interval '1 day' where household_id = ? and invitee_email = ?`,
        [hid, third.email.toLowerCase()],
      );

      await del(owner, hid).expect(200);

      const rows = await sql<{ status: string }[]>(
        'select status from household_invites where household_id = ?',
        [hid],
      );
      expect(rows.map((r) => r.status)).not.toContain('pending');
      expect(rows.some((r) => r.status === 'revoked')).toBe(true);
    });

    it('keeps last_household for the owner', async () => {
      const owner = await registerUser(app, 'transfer-last-owner');
      const member = await registerUser(app, 'transfer-last-member');
      await join(owner, owner.householdId, member);

      const res = await del(owner, owner.householdId).expect(409);
      expect((res.body as { reason: string }).reason).toBe('last_household');
      const rows = await sql<{ n: number }[]>(
        'select count(*)::int as n from household_members where household_id = ?',
        [owner.householdId],
      );
      expect(rows[0]?.n).toBe(2);
    });
  });

  describe('copies', () => {
    interface Shared {
      owner: TestUser;
      b: TestUser;
      c: TestUser;
      hid: string;
      /** B and C ids, ascending. */
      sortedIds: string[];
    }

    async function sharedWithTwo(label: string): Promise<Shared> {
      const owner = await registerUser(app, `${label}-owner`);
      const b = await registerUser(app, `${label}-b`);
      const c = await registerUser(app, `${label}-c`);
      const shared = await createHousehold(owner, 'Shared');
      await join(owner, shared.id, b);
      await join(owner, shared.id, c);
      await http()
        .put(`/households/${shared.id}/me`)
        .set('Authorization', auth(b))
        .send({ display_name: 'B budget' })
        .expect(200);
      const sortedIds = [await userId(b), await userId(c)].sort();
      return { owner, b, c, hid: shared.id, sortedIds };
    }

    const get = async (user: TestUser, path: string): Promise<unknown> =>
      (await http().get(path).set('Authorization', auth(user)).expect(200))
        .body as unknown;

    const post = async (
      user: TestUser,
      path: string,
      body: object,
    ): Promise<{ id: string }> =>
      (
        await http()
          .post(path)
          .set('Authorization', auth(user))
          .send(body)
          .expect(201)
      ).body as { id: string };

    interface ListItem {
      id: string;
      name: string;
      role: string;
      member_count: number;
      copied_from: string | null;
    }

    const households = async (user: TestUser): Promise<ListItem[]> =>
      (await get(user, '/households')) as ListItem[];

    /** Drops ids, so a copy's responses equal the source's. */
    function normalize(value: unknown): unknown {
      if (Array.isArray(value)) return value.map(normalize);
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => k !== 'id' && !k.endsWith('_id'))
            .map(([k, v]) => [k, normalize(v)]),
        );
      }
      return value;
    }

    const isoMonthStart = (offset: number): string => {
      const now = new Date();
      return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1),
      )
        .toISOString()
        .slice(0, 10);
    };

    /** Fills the shared household with every kind of row a copy carries. */
    async function seed(s: Shared): Promise<void> {
      const h = `/households/${s.hid}`;
      const cur = isoMonthStart(0);
      const prev = isoMonthStart(-1);
      const ownerId = await userId(s.owner);
      const food = await post(s.owner, `${h}/categories`, { name: 'Food' });
      const home = await post(s.b, `${h}/categories`, { name: 'Home' });
      const old = await post(s.owner, `${h}/categories`, { name: 'Old' });
      const fruit = await post(s.owner, `${h}/sub-categories`, {
        name: 'Fruit',
        category_id: food.id,
      });
      const shop = await post(s.c, `${h}/markets`, { name: 'New shop' });
      await post(s.owner, `${h}/bills`, {
        bill_date: cur,
        total_amount: 30,
        market_id: shop.id,
        items: [
          { sub_category_id: fruit.id, product_count: 1, amount: 18 },
          { category_id: home.id, product_count: 2, amount: 12 },
        ],
      });
      const b2 = await post(s.b, `${h}/bills`, {
        bill_date: prev,
        total_amount: 20,
        items: [{ category_id: food.id, product_count: 1, amount: 20 }],
      });
      // b3 looks like b2 (same day and amount); the pair is dismissed below.
      const b3 = await post(s.c, `${h}/bills`, {
        bill_date: prev,
        total_amount: 20,
        items: [{ category_id: old.id, product_count: 1, amount: 20 }],
      });
      // b4 looks like b1 and stays suggested.
      await post(s.b, `${h}/bills`, {
        bill_date: cur,
        total_amount: 30,
        items: [{ category_id: home.id, product_count: 1, amount: 30 }],
      });
      // A deleted category an old bill line still points at.
      await http()
        .delete(`${h}/categories/${old.id}`)
        .set('Authorization', auth(s.owner))
        .expect(204);
      await post(s.owner, `${h}/category-limits`, {
        category_id: food.id,
        period_type: 'MONTHLY',
        amount: 100,
      });
      // Start the first version a month earlier, so the change closes it.
      await sql(
        `update category_limits set effective_from = ? where category_id = ?`,
        [prev, food.id],
      );
      await http()
        .put(`${h}/category-limits/${food.id}`)
        .set('Authorization', auth(s.owner))
        .send({ period_type: 'MONTHLY', amount: 150 })
        .expect(200);

      await sql(
        `insert into bills (household_id, amount, bill_date, status, duplicate_of_id, currency, created_by_user_id)
         values (?, 20, ?, 'duplicate', ?, 'EUR', ?)`,
        [s.hid, prev, b2.id, ownerId],
      );
      const [lo, hi] = b2.id < b3.id ? [b2.id, b3.id] : [b3.id, b2.id];
      await sql(
        `insert into bill_duplicate_dismissals (household_id, bill_id, other_bill_id, dismissed_by_user_id)
         values (?, ?, ?, ?)`,
        [s.hid, lo, hi, ownerId],
      );
      const ai = randomUUID();
      await seedAiRequest(app, ai);
      await sql('update ai_requests set image_s3_keys = ? where id = ?', [
        JSON.stringify(['drafts/han-159.jpg']),
        ai,
      ]);
      await sql(
        `insert into bills (household_id, amount, bill_date, status, ai_request_id, currency, created_by_user_id, source)
         values (?, 9, ?, 'draft', ?, 'EUR', ?, 'photo')`,
        [s.hid, cur, ai, ownerId],
      );
      await sql(
        `insert into bills (household_id, amount, bill_date, status, parse_error_code, parse_error_message, currency, created_by_user_id, source)
         values (?, 0, ?, 'failed', 'ai_failed', 'boom', 'EUR', ?, 'photo')`,
        [s.hid, cur, ownerId],
      );
      await sql(
        `insert into category_limit_carry_stops (household_id, category_id, period_type, period_start, created_by_id)
         values (?, ?, 'MONTHLY', ?, ?)`,
        [s.hid, food.id, cur, ownerId],
      );
    }

    /** Every read a copy has to answer exactly like the source. */
    async function capture(user: TestUser, hid: string): Promise<unknown> {
      const h = `/households/${hid}`;
      const cur = isoMonthStart(0);
      const prev = isoMonthStart(-1);
      return normalize({
        bills: await get(user, `${h}/bills`),
        breakdownCur: await get(
          user,
          `${h}/bills/dashboard/spending-breakdown?period=month&anchor=${cur}`,
        ),
        breakdownPrev: await get(
          user,
          `${h}/bills/dashboard/spending-breakdown?period=month&anchor=${prev}`,
        ),
        reportCur: await get(
          user,
          `${h}/category-limits/report?period_type=MONTHLY&date=${cur}`,
        ),
        reportPrev: await get(
          user,
          `${h}/category-limits/report?period_type=MONTHLY&date=${prev}`,
        ),
        drafts: await get(user, `${h}/bills/drafts`),
      });
    }

    interface Possible {
      bill_date: string;
      total_amount: number;
      created_by_name: string | null;
    }

    /**
     * Suggested pairs as sorted bill descriptions: which bill is `bill` and
     * which `other` depends on the ids, so a copy may swap them.
     */
    async function suggested(user: TestUser, hid: string): Promise<string[]> {
      const res = (await get(
        user,
        `/households/${hid}/bills/duplicate-suggestions`,
      )) as { pairs: { bill: Possible; other: Possible }[] };
      return res.pairs
        .map((p) =>
          [p.bill, p.other]
            .map(
              (b) =>
                `${b.bill_date} ${String(b.total_amount)} ${String(b.created_by_name)}`,
            )
            .sort()
            .join(' | '),
        )
        .sort();
    }

    /** The stored image of the only draft, without the signature. */
    async function draftImage(user: TestUser, hid: string): Promise<string> {
      const drafts = (await get(user, `/households/${hid}/bills/drafts`)) as {
        data: { id: string }[];
      };
      const draft = drafts.data[0]?.id ?? '';
      const image = (await get(
        user,
        `/households/${hid}/bills/drafts/${draft}/image`,
      )) as { url: string };
      return image.url.split('?')[0] ?? '';
    }

    it('gives each member a copy', async () => {
      const s = await sharedWithTwo('copies');
      await seed(s);
      const before = (await capture(s.owner, s.hid)) as {
        bills: { data: unknown[] };
        drafts: { data: unknown[] };
        reportCur: { categories: unknown[] };
      };
      // The fixture is really there, so equal captures mean a full copy.
      expect(before.bills.data).toHaveLength(4);
      expect(before.drafts.data).toHaveLength(1);
      expect(before.reportCur.categories).toHaveLength(1);
      // b1/b4 is offered; the dismissed b2/b3 is not.
      const pairsBefore = await suggested(s.owner, s.hid);
      expect(pairsBefore).toHaveLength(1);
      expect(pairsBefore[0]).toContain(isoMonthStart(0));
      const imageBefore = await draftImage(s.owner, s.hid);
      expect(imageBefore).toContain('drafts/han-159.jpg');

      const res = await del(s.owner, s.hid).expect(200);
      const body = res.body as DeleteResult;
      expect(body.outcome).toBe('copied');
      expect(body.transferred_to).toBeNull();
      expect(body.copies.map((x) => x.user_id)).toEqual(s.sortedIds);

      for (const [user, name] of [
        [s.b, 'B budget'],
        [s.c, 'Shared'],
      ] as const) {
        const uid = await userId(user);
        const copy = body.copies.find((x) => x.user_id === uid);
        expect(copy).toBeDefined();
        const hid = copy?.household_id ?? '';
        expect(hid).not.toBe(s.hid);
        const listed = (await households(user)).find((x) => x.id === hid);
        expect(listed).toMatchObject({
          name,
          role: 'owner',
          member_count: 1,
          copied_from: s.hid,
        });
        expect(await get(user, `/households/${hid}`)).toMatchObject({
          copied_from: s.hid,
        });
        expect(await capture(user, hid)).toEqual(before);
        expect(await suggested(user, hid)).toEqual(pairsBefore);
        expect(await draftImage(user, hid)).toBe(imageBefore);
      }
      for (const user of [s.owner, s.b, s.c]) {
        await http()
          .get(`/households/${s.hid}`)
          .set('Authorization', auth(user))
          .expect(403);
      }
    });

    it('keeps household counts', async () => {
      const s = await sharedWithTwo('copies-count');
      const before = (await households(s.b)).length;
      await del(s.owner, s.hid).expect(200);
      expect(await households(s.b)).toHaveLength(before);
    });

    it('copies for a member at the household limit', async () => {
      const s = await sharedWithTwo('copies-limit');
      for (let i = (await households(s.c)).length; i < 5; i++) {
        await createHousehold(s.c, `C${String(i)}`);
      }
      expect(await households(s.c)).toHaveLength(5);

      const res = await del(s.owner, s.hid).expect(200);
      expect((res.body as DeleteResult).outcome).toBe('copied');
      expect(await households(s.c)).toHaveLength(5);
    });
  });
});
