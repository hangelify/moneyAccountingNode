import { Injectable } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import { uuids } from '../../common/utils/uuid-array';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankLinkService } from '../bill';
import { MarketService } from '../market';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import { chargesOf } from './bill-charges';
import { type ConfirmPlan, planConfirm } from './confirm-plan';
import {
  ImportAction,
  type ImportDecisionDto,
  type ImportShopDto,
} from './dto/confirm-bank-import.dto';
import { shopTexts } from './pending-import';

/** Rows whose operation another row of the household holds as a bill. */
const SPENT = `
  select t.id from bank_transactions t
  where t.id = any(?::uuid[]) and exists (
    select 1 from bank_transactions o
    where o.household_id = t.household_id and o.id <> t.id
      and o.status in ('created', 'linked')
      and (o.id = t.duplicate_of_id or o.bank_tx_id = t.bank_tx_id
           or (o.bank_tx_id is null and t.bank_tx_id is null
               and o.fingerprint = t.fingerprint))
  )`;

export interface Confirmation {
  householdId: string;
  userId: string;
  importId: string;
  decisions: ImportDecisionDto[];
  /** The household's shops the user chose for unknown ones. */
  shops?: ImportShopDto[] | null;
}

/** Reads and locks what the decisions of a confirmation need, and plans it. */
@Injectable()
export class ConfirmPlanner {
  constructor(
    private readonly dedup: BankTransactionDedupService,
    private readonly markets: MarketService,
    private readonly links: BankLinkService,
  ) {}

  /** `rows` are the import's, in the order of the statement. */
  async plan(
    tx: EntityManager,
    { householdId, importId, decisions }: Confirmation,
    rows: BankTransaction[],
  ): Promise<ConfirmPlan> {
    const before = new Map(rows.map(({ id, status }) => [id, status]));
    // Another statement may have been confirmed since the upload.
    await this.dedup.markAlreadyImported(tx, importId);
    const spent = await findSpent(
      tx,
      decisions
        .filter(
          ({ action, transaction_id: id }) =>
            action === ImportAction.RESTORE && before.has(id),
        )
        .map(({ transaction_id }) => transaction_id),
    );
    // Read before any name of this request is written: a chosen shop must not
    // make a doubtful bill a sure one.
    const shops = await this.markets.findByNames(
      householdId,
      shopTexts(rows),
      tx,
    );
    const charges = chargesOf(rows, shops);
    const linked = decisions.flatMap(({ bill_id }) => bill_id ?? []);
    const refused = decisions.flatMap(
      ({ refused_bill_id }) => refused_bill_id ?? [],
    );
    // The refused ones too: a delete or a move of them waits.
    const bills = await this.links.lockFree(tx, householdId, charges, [
      ...linked,
      ...refused,
    ]);
    const refusable = await this.links.ofHousehold(tx, householdId, refused);
    return planConfirm({
      rows,
      before,
      spent,
      decisions,
      charges,
      bills,
      refusable,
    });
  }
}

async function findSpent(
  tx: EntityManager,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = (await tx
    .getConnection()
    .execute(SPENT, [uuids(ids)], 'all', tx.getTransactionContext())) as {
    id: string;
  }[];
  return new Set(rows.map(({ id }) => id));
}
