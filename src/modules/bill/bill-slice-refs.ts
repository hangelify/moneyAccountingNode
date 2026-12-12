import type { Connection } from '@mikro-orm/core';
import { Currency } from '../../types/currency.enum';

// What the sliced bill lists answer about their subject (HAN-149, HAN-198).

export interface CategoryRefRow {
  id: string;
  name: string;
  archived: boolean;
  household_currency: Currency;
}

/** The household's category, archived included; undefined when not its. */
export async function readCategoryRef(
  conn: Connection,
  householdId: string,
  categoryId: string,
): Promise<CategoryRefRow | undefined> {
  const rows = (await conn.execute(
    `SELECT c.id, c.name, (c.deleted_at IS NOT NULL) AS archived,
            h.currency AS household_currency
     FROM   categories c
     JOIN   households h ON h.id = c.household_id
     WHERE  c.id = ? AND c.household_id = ?`,
    [categoryId, householdId],
  )) as CategoryRefRow[];
  return rows[0];
}

export async function readHouseholdCurrency(
  conn: Connection,
  householdId: string,
): Promise<Currency> {
  const rows = (await conn.execute(
    `SELECT currency FROM households WHERE id = ?`,
    [householdId],
  )) as { currency: Currency }[];
  const row = rows[0];
  if (!row) throw new Error(`Household ${householdId} not found`);
  return row.currency;
}
