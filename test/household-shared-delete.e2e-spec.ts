import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { MikroORM } from '@mikro-orm/core';
import {
  createTestApp,
  registerUser,
  resetThrottling,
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
});
