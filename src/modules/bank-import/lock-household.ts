import { NotFoundException } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import type { Currency } from '../../types/currency.enum';

/**
 * The currency of a live household, locked as its delete locks it: the two
 * wait for each other, and so do two confirmations or unlinks.
 */
export async function lockHousehold(
  tx: EntityManager,
  householdId: string,
): Promise<Currency> {
  const [household] = (await tx.getConnection().execute(
    `select currency from households
     where id = ? and deleted_at is null for no key update`,
    [householdId],
    'all',
    tx.getTransactionContext(),
  )) as { currency: Currency }[];
  if (!household) {
    throw new NotFoundException(`Household with ID ${householdId} not found`);
  }
  return household.currency;
}
