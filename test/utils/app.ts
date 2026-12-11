import { Test, TestingModuleBuilder } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  getOptionsToken,
  getStorageToken,
  ThrottlerStorageService,
} from '@nestjs/throttler';
import request from 'supertest';
import { MikroORM } from '@mikro-orm/core';
import { APP_THROTTLERS, AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { loadSwaggerOptions } from '../../src/config/swagger';
import { parseTrustProxy } from '../../src/config/trust-proxy';
import {
  InMemoryLoginAttemptStore,
  LOGIN_ATTEMPT_STORE,
} from '../../src/modules/auth';
import { MAIL_SENDER } from '../../src/modules/mail';
import { InMemoryMailSender } from './mail';
import type { TokenResponseDto } from '../../src/modules/auth';
import { defined } from '../../src/common/testing/defined';

export interface TestAppOptions {
  /** TRUST_PROXY value, as main.ts would read it. */
  trustProxy?: string;
  /** Environment overrides for the Swagger settings (e.g. NODE_ENV). */
  env?: NodeJS.ProcessEnv;
  /** Extra provider overrides (e.g. stubbing an external API). */
  override?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
}

/**
 * Builds AppModule configured exactly like main.ts. Rate-limit and
 * login-failure counters live in memory, per app instance, instead of Redis:
 * every app starts at zero and
 * no test needs a Redis server or leaves counters behind. Emails are kept in
 * memory too (see sentMail), no SMTP server is contacted.
 */
export async function createTestApp(
  options: TestAppOptions = {},
): Promise<NestExpressApplication> {
  let builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(getOptionsToken())
    .useValue({ throttlers: APP_THROTTLERS })
    .overrideProvider(LOGIN_ATTEMPT_STORE)
    .useValue(new InMemoryLoginAttemptStore())
    .overrideProvider(MAIL_SENDER)
    .useValue(new InMemoryMailSender());
  if (options.override) builder = options.override(builder);

  const moduleFixture = await builder.compile();
  const app = moduleFixture.createNestApplication<NestExpressApplication>({
    logger: ['error', 'warn'],
  });
  configureApp(app, {
    trustProxy: parseTrustProxy(options.trustProxy),
    swagger: loadSwaggerOptions({ ...process.env, ...options.env }),
  });
  await app.init();
  return app;
}

/**
 * Saves an audited AI request under this id, for specs that stand in for the
 * AI call: a draft links to its AI request by foreign key.
 */
export async function seedAiRequest(
  app: NestExpressApplication,
  id: string,
): Promise<void> {
  await app
    .get(MikroORM)
    .em.getConnection()
    .execute(
      `insert into ai_requests (id, task_name, status, required_capabilities, prompt)
       values (?, 'e2e-stub', 'SUCCESS', '[]', '{"messages":[]}')
       on conflict (id) do nothing`,
      [id],
    );
}

/**
 * Drops every rate-limit counter of the app. Since @nestjs/throttler 6.8 the
 * hit history lives apart from `storage` (and recomputes it on every hit), so
 * clearing `storage` alone resets nothing; onApplicationShutdown clears both,
 * and the idle sweep restarts on the next hit.
 */
export function resetThrottling(app: NestExpressApplication): void {
  app.get<ThrottlerStorageService>(getStorageToken()).onApplicationShutdown();
}

export interface TestUser {
  email: string;
  password: string;
  accessToken: string;
  refreshToken: string;
  householdId: string;
}

let userSeq = 0;

/**
 * Registers a user; registration also creates their personal household.
 * The email is marked verified directly in the database unless
 * `verified: false`, so specs do not spend the verify-email rate limit.
 * The household id is read from the database: an unverified user cannot
 * list households.
 */
export async function registerUser(
  app: NestExpressApplication,
  label = 'user',
  { verified = true }: { verified?: boolean } = {},
): Promise<TestUser> {
  const email = `${label}-${++userSeq}-${Date.now()}@example.com`;
  const password = 'password123';
  const reg = await request(app.getHttpServer())
    .post('/auth/register')
    .set('X-Client-Type', 'mobile')
    .send({ email, password, first_name: label })
    .expect(201);
  const tokens = reg.body as TokenResponseDto;
  const connection = app.get(MikroORM).em.getConnection();
  if (verified) {
    await connection.execute(
      'update users set email_verified_at = now(), email_verification_token_hash = null, email_verification_expires_at = null where email = ?',
      [email],
    );
  }

  const household = defined(
    (
      (await connection.execute(
        'select m.household_id from household_members m join users u on u.id = m.user_id where u.email = ?',
        [email],
      )) as { household_id: string }[]
    )[0],
  );

  return {
    email,
    password,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    householdId: household.household_id,
  };
}

/** Leaves the household without groups; its categories become ungrouped. */
export async function removeDefaultGroups(
  app: NestExpressApplication,
  householdId: string,
): Promise<void> {
  await app
    .get(MikroORM)
    .em.getConnection()
    .execute('delete from category_groups where household_id = ?', [
      householdId,
    ]);
}
