import { Injectable } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { Bill } from '../../entities/bill.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankBillService, BankLinkService, rejectRows } from '../bill';
import { MarketService } from '../market';
import type { ConfirmPlan } from './confirm-plan';
import type { Confirmation } from './confirm-planner.service';
import { planLinkNames } from './link-names';
import { shopTexts } from './pending-import';
import {
  type NameLinks,
  planShopChoices,
  type ShopChoices,
} from './shop-choices';
import { shopKey } from './unknown-shops';

interface PlannedNames extends Pick<ShopChoices, 'errors'> {
  /** Names to record before the bills are created. */
  record: NameLinks;
  /** Names of other markets, to move after that. */
  move: NameLinks;
}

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
    const names = await this.planNames(tx, args, rows, plan);
    const errors = [
      ...[...plan.errors, ...checked.errors].toSorted(
        (a, b) => a.index - b.index,
      ),
      ...names.errors,
    ];
    if (errors.length > 0) rejectRows(errors);
    // Before the bills, which find their shops by these names.
    if (names.record.length > 0) {
      await this.markets.linkNames(tx, householdId, names.record);
    }
    const bills = await this.bills.create(
      tx,
      { householdId, userId, refused: plan.refused },
      expenses,
      checked,
    );
    await this.writeRows(tx, args, plan, bills);
    // After the bills: this statement goes as its preview showed it.
    if (names.move.length > 0) {
      await this.markets.moveNames(tx, householdId, names.move);
    }
    return bills;
  }

  /** `bills` are those of the plan's expenses, in their order. */
  private async writeRows(
    tx: EntityManager,
    by: Confirmation,
    plan: ConfirmPlan,
    bills: Bill[],
  ): Promise<void> {
    const refused: [string, string][] = [];
    for (const [position, { row, refusedBillId }] of plan.expenses.entries()) {
      const bill = bills[position];
      row.status = BankTransactionStatus.CREATED;
      row.bill = bill;
      row.duplicate_of = null;
      if (bill && refusedBillId) refused.push([bill.id, refusedBillId]);
    }
    await this.links.refuse(tx, by, refused);
    for (const { row, bill } of plan.links) {
      row.status = BankTransactionStatus.LINKED;
      row.bill = tx.getReference(Bill, bill.id);
      row.duplicate_of = null;
    }
    await this.links.touch(
      tx,
      plan.links.map(({ bill }) => bill.id),
    );
    for (const row of plan.skipped) {
      row.status = BankTransactionStatus.SKIPPED_BY_USER;
      row.duplicate_of = null;
    }
  }

  /**
   * What the chosen shops and those of the explicitly linked bills are to
   * remember; it stays true until `tx` ends.
   */
  private async planNames(
    tx: EntityManager,
    { householdId, shops }: Confirmation,
    rows: BankTransaction[],
    { expenses, links }: ConfirmPlan,
  ): Promise<PlannedNames> {
    const choices = shops ?? [];
    const linkedMarkets = links.flatMap(({ index, bill }) =>
      index === null ? [] : (bill.market_id ?? []),
    );
    if (choices.length === 0 && linkedMarkets.length === 0) {
      return { record: [], move: [], errors: [] };
    }
    await this.markets.lockNames(tx, householdId);
    const texts = shopTexts(rows);
    const known = await this.markets.findByNames(householdId, texts, tx);
    const live = await this.markets.holdLive(tx, householdId, [
      ...choices.map(({ market_id }) => market_id),
      ...linkedMarkets,
    ]);
    const chosen = planShopChoices({
      rows,
      shops: known,
      live,
      billed: new Set([...expenses, ...links].map(({ row }) => row.id)),
      choices,
    });
    const chosenRows = new Set(choices.map((choice) => choice.transaction_id));
    const linked = planLinkNames({
      links,
      shops: known,
      chosen: new Set(
        rows
          .filter(({ id }) => chosenRows.has(id))
          .flatMap((row) => shopKey(row) ?? []),
      ),
      live,
    });
    return {
      record: [...chosen.links, ...linked.record],
      move: linked.move,
      errors: chosen.errors,
    };
  }
}
