import { createMikroOrmConfig } from './mikro-orm.config';

describe('createMikroOrmConfig', () => {
  it('runs each migration in its own transaction', () => {
    const migrations = createMikroOrmConfig().migrations;
    expect(migrations?.transactional).not.toBe(false);
    expect(migrations?.allOrNothing).toBe(false);
  });

  // HAN-269: the budget revision triggers and their functions live in a
  // migration; schema diffs must not offer to drop them.
  it('leaves hand-written triggers and functions to the migrations', () => {
    const generator = createMikroOrmConfig().schemaGenerator;
    expect(generator?.ignoreTriggers).toBe(true);
    expect(generator?.ignoreRoutines).toBe(true);
  });
});
