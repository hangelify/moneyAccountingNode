import { Injectable } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { Bill } from '../../entities/bill.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankBillService, BankLinkService, rejectRows } from '../bill';
import { MarketService } from '../market';
import type { ConfirmPlan } from './confirm-plan';
import type { Confirmation } from './confirm-planner.service';
import { shopTexts } from './pending-import';
import { planShopChoices, type ShopChoices } from './shop-choices';

/** Writes what a confirmation planned, in its transaction. */
@Injectable()
export class ConfirmWriter {
  constructor(
    private readonly bills: BankBillService,
    private readonly markets: MarketService,
    private readonly links: BankLinkService,
  ) {}

  /** Writes the bills and the outcome of the rows; 400 with every error. */
  async apply(
    tx: EntityManager,
    args: Confirmation,
    rows: BankTransaction[],
    plan: ConfirmPlan,
  ): Promise<Bill[]> {
    const { householdId, userId } = args;
    const expenses = plan.expenses.map(({ expense }) => expense);
    const checked = await this.bills.check(tx, householdId, expenses);
    const chosen = await this.planShops(tx, args, rows, plan);
    const errors = [
      ...[...plan.errors, ...checked.errors].toSorted(
        (a, b) => a.index - b.index,
      ),
      ...chosen.errors,
    ];
    if (errors.length > 0) rejectRows(errors);
    // Before the bills, which find their shops by these names.
    if (chosen.links.length > 0) {
      await this.markets.linkNames(tx, householdId, chosen.links);
    }
    const bills = await this.bills.create(
      tx,
      { householdId, userId, refused: plan.refused },
      expenses,
      checked,
    );
    for (const [position, { row }] of plan.expenses.entries()) {
      row.status = BankTransactionStatus.CREATED;
      row.bill = bills[position];
      row.duplicate_of = null;
    }
    for (const { row, billId } of plan.links) {
      row.status = BankTransactionStatus.LINKED;
      row.bill = tx.getReference(Bill, billId);
      row.duplicate_of = null;
    }
    await this.links.touch(
      tx,
      plan.links.map(({ billId }) => billId),
    );
    for (const row of plan.skipped) {
      row.status = BankTransactionStatus.SKIPPED_BY_USER;
      row.duplicate_of = null;
    }
    return bills;
  }

  /** What the chosen shops are to remember; it stays true until `tx` ends. */
  private async planShops(
    tx: EntityManager,
    { householdId, shops: choices }: Confirmation,
    rows: BankTransaction[],
    { expenses, links }: ConfirmPlan,
  ): Promise<ShopChoices> {
    if (!choices?.length) return { links: [], errors: [] };
    await this.markets.lockNames(tx, householdId);
    const texts = shopTexts(rows);
    return planShopChoices({
      rows,
      shops: await this.markets.findByNames(householdId, texts, tx),
      live: await this.markets.holdLive(
        tx,
        householdId,
        choices.map(({ market_id }) => market_id),
      ),
      billed: new Set([...expenses, ...links].map(({ row }) => row.id)),
      choices,
    });
  }
}
