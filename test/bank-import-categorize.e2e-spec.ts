import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import sharp from 'sharp';
import type { Test } from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import { BankImportsClient, type Row } from './utils/bank-imports';
import { defined } from '../src/common/testing/defined';
import { AnthropicProvider, DeepSeekProvider } from '../src/modules/ai-gateway';
import type { BankImportPreviewDto } from '../src/modules/bank-import';
import { STORAGE_SERVICE } from '../src/modules/storage';

interface AiMessages {
  messages: { role: string; text: string }[];
}
interface AiAnswer {
  text: string;
  json: unknown;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
}

const SHOPS = [
  'LINELLA 222',
  'Alpha',
  'Bravo',
  'Charlie',
  'Delta',
  'Echo',
  'Foxtrot',
  'Golf',
  'Kilo',
  'Lima',
];

const letters = 'abcdefghijklmnopqrstuvwxyz';
const MANY = Array.from(
  { length: 301 },
  (_, i) => `Zq${letters.charAt(Math.floor(i / 26))}${letters.charAt(i % 26)}`,
);

const answerWith = (answers: number[][]): AiAnswer => ({
  text: JSON.stringify({ answers }),
  json: { answers },
  model: 'claude-sonnet-4-6',
  usage: { inputTokens: 100, outputTokens: 10 },
});

/** The JSON list with this name in what was sent to the AI. */
const listIn = ({ messages }: AiMessages, name: string): { n: number }[] => {
  const text = defined(messages.find(({ role }) => role === 'user')).text;
  const line = defined(text.split('\n').find((l) => l.startsWith(`${name}: `)));
  return JSON.parse(line.slice(name.length + 2)) as { n: number }[];
};

/** Puts every shop into the first category. */
const answerAll = (req: AiMessages): Promise<AiAnswer> => {
  const category = defined(listIn(req, 'categories')[0]).n;
  return Promise.resolve(
    answerWith(listIn(req, 'shops').map(({ n }) => [n, category, 90])),
  );
};

const fakeProvider = (
  name: string,
  capabilities: string[],
  complete: unknown,
): object => ({
  name,
  capabilities: new Set(capabilities),
  isConfigured: true,
  defaultModel: 'claude-sonnet-4-6',
  complete,
  isTransient: () => false,
});

// AI categories of a statement's new shops over HTTP (HAN-79). Only the
// providers are fakes: the gateway, its audit and its limits are real.
describe('Bank import categorize (e2e)', () => {
  let app: NestExpressApplication;
  let imports: BankImportsClient;
  let user: TestUser;
  const complete = jest.fn<Promise<AiAnswer>, [AiMessages]>();
  const fallback = jest.fn<Promise<AiAnswer>, [AiMessages]>();

  const addImport = async (names: string[]): Promise<string> => {
    const id = await imports.addImport(user.householdId);
    for (const [index, raw_merchant] of names.entries()) {
      await imports.addRow(user.householdId, id, index, { raw_merchant });
    }
    return id;
  };

  const ask = (id: string, as = user, hid = user.householdId): Test =>
    imports.send('post', `/${id}/categorize`, as, hid);

  const categorized = async (id: string): Promise<BankImportPreviewDto> =>
    (await ask(id).expect(200)).body as BankImportPreviewDto;

  const preview = async (id: string): Promise<BankImportPreviewDto> =>
    (await imports.send('get', `/${id}/preview`, user).expect(200))
      .body as BankImportPreviewDto;

  const confirm = (id: string, decisions: unknown = []): Test =>
    imports.send('post', `/${id}/confirm`, user).send({ decisions });

  /** What the audit keeps of the requests about the user's shops. */
  const requests = (): Promise<Row[]> =>
    imports.sql(
      `select r.*, u.email from ai_requests r left join users u on u.id = r.user_id
       where r.household_id = ? and r.task_name = 'bank-import.categorize-shops'`,
      [user.householdId],
    );

  const attempts = (): Promise<Row[]> =>
    imports.sql(
      `select a.* from ai_request_attempts a
       join ai_requests r on r.id = a.ai_request_id
       where r.household_id = ? order by a.attempt_number`,
      [user.householdId],
    );

  const aiError = (statusCode: number): Row => ({
    statusCode,
    error: expect.any(String) as string,
    message: expect.any(String) as string,
    request_id: null,
  });

  beforeAll(async () => {
    app = await createTestApp({
      override: (builder) =>
        builder
          .overrideProvider(AnthropicProvider)
          .useValue(
            fakeProvider('anthropic', ['text', 'vision', 'json'], complete),
          )
          .overrideProvider(DeepSeekProvider)
          .useValue(fakeProvider('deepseek', ['text', 'json'], fallback))
          .overrideProvider(STORAGE_SERVICE)
          .useValue({ put: () => Promise.resolve({ key: 'photo.jpg' }) }),
    });
    imports = new BankImportsClient(app);
  });

  beforeEach(async () => {
    resetThrottling(app);
    complete.mockReset().mockImplementation(answerAll);
    fallback.mockReset().mockRejectedValue(new Error('not expected'));
    user = await registerUser(app, 'categorize');
  });

  afterAll(async () => {
    await app.close();
  });

  it('asks the AI once for ten new shops', async () => {
    const id = await addImport(SHOPS);
    expect((await preview(id)).unasked_shops).toBe(10);

    const answer = await categorized(id);

    expect(answer.unasked_shops).toBe(0);
    expect(answer.groups.new.rows).toHaveLength(10);
    for (const { category } of answer.groups.new.rows) {
      expect(category).toMatchObject({ source: 'ai', confidence: 0.9 });
    }
    expect(await preview(id)).toEqual(answer);
    expect(await categorized(id)).toEqual(answer);
    expect(await requests()).toHaveLength(1);
  });

  it('remembers what was confirmed', async () => {
    const june = await addImport(SHOPS);
    await categorized(june);
    await confirm(june).expect(200);

    const july = await addImport(SHOPS);
    const answer = await categorized(july);
    for (const { category } of answer.groups.new.rows) {
      expect(category).toMatchObject({ source: 'ai', confidence: null });
    }
    expect(await requests()).toHaveLength(1);
  });

  it('sends and stores only what it may', async () => {
    const id = await addImport(['LINELLA 222']);
    await imports.addRow(user.householdId, id, 1, {
      raw_merchant: 'P2P IVAN',
      type: 'transfer',
      status: 'skipped',
    });
    await categorized(id);

    const sent = JSON.stringify(complete.mock.calls[0]?.[0]);
    expect(sent).toContain('Linella');
    expect(sent).not.toMatch(/55\.69|2026-06-05|IVAN|222/);
    const [stored] = await requests();
    expect(stored).toMatchObject({
      email: user.email,
      household_id: user.householdId,
      status: 'SUCCESS',
    });
    expect(JSON.stringify(stored)).not.toMatch(/linella/i);
  });

  it('gives no category for an unknown number', async () => {
    complete.mockResolvedValue(answerWith([[1, 999, 90]]));
    const answer = await categorized(await addImport(['LINELLA 222']));
    expect(answer.groups.new.rows).toMatchObject([{ category: null }]);
    expect(answer.unasked_shops).toBe(0);
  });

  it('asks 301 shops in two calls', async () => {
    const id = await addImport(MANY);
    expect((await preview(id)).unasked_shops).toBe(301);
    const left: number[] = [];
    for (let call = 0; call < 3; call++) {
      left.push((await categorized(id)).unasked_shops);
    }
    expect(left).toEqual([1, 0, 0]);
    expect(await requests()).toHaveLength(2);
  }, 30_000);

  it('leaves a refused suggestion out', async () => {
    const june = await addImport(['LINELLA 222']);
    const [row] = (await categorized(june)).groups.new.rows;
    const refusal = {
      transaction_id: defined(row).id,
      action: 'create',
      no_category: true,
    };
    const both = await confirm(june, [
      { ...refusal, category_id: row?.category?.category_id },
    ]).expect(400);
    expect(both.body).toMatchObject({
      errors: [{ index: 0, field: 'category_id' }],
    });

    await confirm(june, [refusal]).expect(200);
    expect(
      await imports.sql(
        `select l.category_id from bill_sub_categories l
         join bills b on b.id = l.bill_id where b.household_id = ?`,
        [user.householdId],
      ),
    ).toEqual([{ category_id: null }]);
    const next = await preview(await addImport(['LINELLA 222']));
    expect(next.groups.new.rows).toMatchObject([{ category: null }]);
    expect(next.unasked_shops).toBe(1);
  });

  it('falls over to the next provider', async () => {
    complete.mockRejectedValue(new Error('down'));
    fallback.mockImplementation(answerAll);
    const answer = await categorized(await addImport(['LINELLA 222']));
    expect(answer.groups.new.rows).toMatchObject([
      { category: { source: 'ai', confidence: 0.9 } },
    ]);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('still confirms without AI', async () => {
    complete.mockRejectedValue(new Error('down'));
    const id = await addImport(['LINELLA 222']);
    const failed = await ask(id).expect(502);
    expect(failed.body).toEqual({
      ...aiError(502),
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
    expect(await preview(id)).toMatchObject({
      status: 'pending',
      unasked_shops: 1,
    });
    await confirm(id).expect(200);
  });

  it('stores no name from a failed answer', async () => {
    const answers = 'LINELLA is a shop';
    complete.mockResolvedValue({
      ...answerWith([]),
      text: answers,
      json: { answers },
    });
    fallback.mockRejectedValue(
      Object.assign(new Error('Bad input: Linella'), { status: 400 }),
    );
    await ask(await addImport(['LINELLA 222'])).expect(502);

    const failed = await attempts();
    expect(failed).toMatchObject([
      { error_code: 'SCHEMA_INVALID', raw_response_text: null },
      { error_code: 'PROVIDER_ERROR', raw_response_text: null },
    ]);
    expect(JSON.stringify([failed, await requests()])).not.toMatch(/linella/i);
  });

  it('still stores the failed answer about a photo', async () => {
    const text = '{"items":"LINELLA"}';
    complete.mockResolvedValue({
      ...answerWith([]),
      text,
      json: { items: 'LINELLA' },
    });
    const image = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#fff' },
    })
      .jpeg()
      .toBuffer();
    await request(app.getHttpServer())
      .post(`/households/${user.householdId}/bills/parse-photo`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .attach('image', image, {
        filename: 'bill.jpg',
        contentType: 'image/jpeg',
      })
      .expect(502);
    expect(await attempts()).toMatchObject([
      {
        error_code: 'SCHEMA_INVALID',
        error_message: expect.stringContaining('"items"') as string,
        raw_response_text: text,
      },
    ]);
  });

  it('refuses over the daily budget', async () => {
    await imports.sql(
      `insert into ai_requests (task_name, user_id, status, required_capabilities, total_cost_usd)
       select 'e2e', id, 'SUCCESS', '[]', 1 from users where email = ?`,
      [user.email],
    );
    const id = await addImport(['LINELLA 222']);
    const failed = await ask(id).expect(429);
    expect(failed.body).toEqual(aiError(429));
    expect(complete).not.toHaveBeenCalled();
  });

  it("shares the photo's limit of requests", async () => {
    const id = await addImport([]);
    for (let call = 0; call < 10; call++) await ask(id).expect(200);
    const refused = await ask(id).expect(429);
    expect(refused.headers['retry-after']).toBeDefined();
    expect(refused.body).toEqual(aiError(429));
    // The counter is the one of parse-photo.
    await request(app.getHttpServer())
      .post(`/households/${user.householdId}/bills/parse-photo`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(429);
  });

  it('lets any member ask', async () => {
    const id = await addImport(['LINELLA 222']);
    const member = await registerUser(app, 'member');
    await ask(id, member).expect(403);
    await imports.join(member, user.householdId);
    await ask(id, member).expect(200);

    await request(app.getHttpServer())
      .post(`/households/${user.householdId}/bank-imports/${id}/categorize`)
      .expect(401);
    const own = await ask(id, member, member.householdId).expect(404);
    expect(own.body).toEqual(aiError(404));
    await ask('not-a-uuid').expect(400);

    await confirm(id).expect(200);
    const late = await ask(id).expect(409);
    expect(late.body).toEqual({
      ...aiError(409),
      reason: 'not_pending',
      status: 'confirmed',
    });
  });

  it('documents the statuses', async () => {
    const res = await request(app.getHttpServer()).get('/api-json').expect(200);
    const { paths } = res.body as {
      paths: Record<string, { post: { responses: Record<string, unknown> } }>;
    };
    const { responses } = defined(
      paths['/households/{hid}/bank-imports/{id}/categorize'],
    ).post;
    expect(Object.keys(responses).sort()).toEqual(
      [200, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503].map(String),
    );
  });
});

// No AI provider key at all, as on a dev machine with only manual accounting.
describe('Bank import categorize without any AI provider (e2e)', () => {
  let app: NestExpressApplication;
  const saved = {
    key: process.env['ANTHROPIC_API_KEY'],
    required: process.env['AI_REQUIRED'],
  };

  beforeAll(async () => {
    delete process.env['ANTHROPIC_API_KEY'];
    process.env['AI_REQUIRED'] = 'false';
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    if (saved.key === undefined) delete process.env['ANTHROPIC_API_KEY'];
    else process.env['ANTHROPIC_API_KEY'] = saved.key;
    if (saved.required === undefined) delete process.env['AI_REQUIRED'];
    else process.env['AI_REQUIRED'] = saved.required;
  });

  it('answers 503 when AI is not configured', async () => {
    const imports = new BankImportsClient(app);
    const user = await registerUser(app, 'no-ai');
    const id = await imports.addImport(user.householdId);
    await imports.addRow(user.householdId, id, 0);

    const res = await imports
      .send('post', `/${id}/categorize`, user)
      .expect(503);
    expect(res.body).toEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      message: expect.not.stringMatching(/photo|image/i) as string,
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
    expect(res.headers['retry-after']).toBeUndefined();

    await imports.send('get', `/${id}/preview`, user).expect(200);
    await imports
      .send('post', `/${id}/confirm`, user)
      .send({ decisions: [] })
      .expect(200);
  });
});
