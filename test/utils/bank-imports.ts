import { createHash, randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { MikroORM } from '@mikro-orm/postgresql';
import request from 'supertest';
import type { Test } from 'supertest';
import type { TestUser } from './app';

export type Row = Record<string, unknown>;

const randomSha = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

/** Bank imports of a test app: requests as a user, and rows put in with SQL. */
export class BankImportsClient {
  constructor(private readonly app: NestExpressApplication) {}

  sql(query: string, params: unknown[] = []): Promise<Row[]> {
    return this.app
      .get(MikroORM)
      .em.getConnection()
      .execute<Row[]>(query, params);
  }

  /** A request to the imports of `hid`, the user's own household by default. */
  send(
    method: 'get' | 'post' | 'delete',
    path: string,
    user: TestUser,
    hid = user.householdId,
  ): Test {
    return request(this.app.getHttpServer())
      [method](`/households/${hid}/bank-imports${path}`)
      .set('Authorization', `Bearer ${user.accessToken}`);
  }

  async insert(table: string, row: Row): Promise<string> {
    const values = { id: randomUUID(), ...row };
    const columns = Object.keys(values);
    await this.sql(
      `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
      Object.values(values),
    );
    return values.id;
  }

  addImport(householdId: string, row: Row = {}): Promise<string> {
    return this.insert('bank_imports', {
      household_id: householdId,
      bank: 'maib',
      format: 'pdf',
      file_sha256: randomSha(),
      status: 'pending',
      ...row,
    });
  }

  addRow(
    householdId: string,
    importId: string,
    row_index: number,
    row: Row = {},
  ): Promise<string> {
    return this.insert('bank_transactions', {
      import_id: importId,
      household_id: householdId,
      row_index,
      operation_date: '2026-06-05',
      amount: '-55.69',
      currency: 'MDL',
      raw_merchant: 'LINELLA 222',
      fingerprint: randomSha(),
      type: 'expense',
      ...row,
    });
  }

  /** Makes a user a member of another household. */
  async join(member: TestUser, householdId: string): Promise<void> {
    await this.sql(
      `insert into household_members (household_id, user_id, role)
       select ?, id, 'member' from users where email = ?`,
      [householdId, member.email],
    );
  }
}
