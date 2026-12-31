import type { EntityManager } from '@mikro-orm/core';
import { execRows, toStoredName } from './market-names';

/** Inserts a market for a name; returns its id. */
export async function insertMarket(
  em: EntityManager,
  householdId: string,
  dto: { name: string; city?: string; country?: string; address?: string },
): Promise<string> {
  const { display } = toStoredName(dto.name);
  // The previous version takes no lock during a deploy: its concurrent
  // insert of the same name is waited for and then read back below, instead
  // of the unique violation aborting the caller's transaction.
  const inserted = await execRows<{ id: string }>(
    em,
    `INSERT INTO markets (name, city, country, address, household_id)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (household_id, lower(name)) WHERE deleted_at IS NULL
     DO NOTHING
     RETURNING id`,
    [
      display,
      dto.city ?? null,
      dto.country ?? null,
      dto.address ?? null,
      householdId,
    ],
  );
  const [row] = inserted.length
    ? inserted
    : await execRows<{ id: string }>(
        em,
        `SELECT id FROM markets
         WHERE  household_id = ? AND lower(name) = lower(?)
           AND  deleted_at IS NULL`,
        [householdId, display],
      );
  if (!row) {
    // The insert hit the unique index, so the select must see that row.
    throw new Error(`Market "${display}" neither inserted nor found`);
  }
  return row.id;
}
