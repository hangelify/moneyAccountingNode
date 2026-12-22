import { createMikroOrmConfig } from './mikro-orm.config';

describe('createMikroOrmConfig', () => {
  it('runs each migration in its own transaction', () => {
    const migrations = createMikroOrmConfig().migrations;
    expect(migrations?.transactional).not.toBe(false);
    expect(migrations?.allOrNothing).toBe(false);
  });
});
