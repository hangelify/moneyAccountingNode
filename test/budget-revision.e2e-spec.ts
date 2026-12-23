import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import type {
  HouseholdDetailResponseDto,
  HouseholdRevisionDto,
  InviteResponseDto,
} from '../src/modules/household';

// HAN-269: a member asks cheaply whether the shared budget changed. The
// revision grows when another member writes and stays put on reads.
describe('Budget revision (e2e)', () => {
  let app: NestExpressApplication;
  let owner: TestUser;
  let jane: TestUser;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const auth = (user: TestUser): string => `Bearer ${user.accessToken}`;
  const base = (): string => `/households/${owner.householdId}`;

  async function revision(user: TestUser): Promise<number> {
    const res = await http()
      .get(`${base()}/revision`)
      .set('Authorization', auth(user))
      .expect(200);
    const { revision } = res.body as HouseholdRevisionDto;
    expect(typeof revision).toBe('number');
    return revision;
  }

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(async () => {
    resetThrottling(app);
    owner = await registerUser(app, 'owner');
    jane = await registerUser(app, 'jane');
    const invite = await http()
      .post(`${base()}/invites`)
      .set('Authorization', auth(owner))
      .send({ email: jane.email })
      .expect(201);
    await http()
      .post('/households/invites/accept')
      .set('Authorization', auth(jane))
      .send({ token: (invite.body as InviteResponseDto).token })
      .expect(204);
  });

  afterAll(async () => {
    await app.close();
  });

  it('does not change on reads', async () => {
    const first = await revision(jane);
    await http()
      .get(`${base()}/category-limits`)
      .set('Authorization', auth(jane))
      .expect(200);
    expect(await revision(jane)).toBe(first);
  });

  it('grows for the member when the owner sets a group limit', async () => {
    const before = await revision(jane);
    const group = await http()
      .post(`${base()}/category-groups`)
      .set('Authorization', auth(owner))
      .send({ name: 'Weekly shop' })
      .expect(201);
    await http()
      .post(
        `${base()}/category-limits/groups/${(group.body as { id: string }).id}`,
      )
      .set('Authorization', auth(owner))
      .send({ period_type: 'MONTHLY', amount: 400 })
      .expect(201);
    expect(await revision(jane)).toBeGreaterThan(before);
  });

  it('is in the household details', async () => {
    const res = await http()
      .get(base())
      .set('Authorization', auth(jane))
      .expect(200);
    expect((res.body as HouseholdDetailResponseDto).revision).toBe(
      await revision(jane),
    );
  });

  it('keeps growing when the household is renamed after a write', async () => {
    await http()
      .post(`${base()}/categories`)
      .set('Authorization', auth(owner))
      .send({ name: 'Fun' })
      .expect(201);
    const afterWrite = await revision(owner);
    await http()
      .put(base())
      .set('Authorization', auth(owner))
      .send({ name: 'Our budget' })
      .expect(200);
    expect(await revision(owner)).toBeGreaterThan(afterWrite);
  });

  it('refuses users outside the household', async () => {
    const stranger = await registerUser(app, 'stranger');
    await http()
      .get(`${base()}/revision`)
      .set('Authorization', auth(stranger))
      .expect(403);
  });

  it('is documented in Swagger', async () => {
    const res = await http().get('/api-json').expect(200);
    const doc = res.body as {
      paths: Record<string, Record<string, unknown>>;
      components: {
        schemas: Record<string, { properties?: Record<string, unknown> }>;
      };
    };
    expect(doc.paths['/households/{hid}/revision']?.['get']).toBeDefined();
    for (const name of ['HouseholdRevisionDto', 'HouseholdDetailResponseDto']) {
      expect(
        doc.components.schemas[name]?.properties?.['revision'],
      ).toMatchObject({ type: 'number' });
    }
  });
});
