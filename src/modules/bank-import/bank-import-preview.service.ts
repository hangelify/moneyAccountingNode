import { Injectable } from '@nestjs/common';
import { EntityManager, LoadStrategy } from '@mikro-orm/core';
import { BankImport } from '../../entities/bank-import.entity';
import { Category } from '../../entities/category.entity';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { loadBatchRefs } from '../bill';
import { MarketService } from '../market';
import { importNotFound, importNotPending } from './bank-import.errors';
import { countByStatus, toImportDto } from './bank-import.mapper';
import { toPreviewGroups } from './bank-import-preview';
import type { BankImportPreviewDto } from './dto/bank-import-preview.dto';
import { shopsToAsk, suggestionOf } from './shop-categories';

/** What a pending import holds, before the user confirms it (HAN-78). */
@Injectable()
export class BankImportPreviewService {
  constructor(
    private readonly em: EntityManager,
    private readonly markets: MarketService,
  ) {}

  /** 409 unless the import is pending. Writes nothing. */
  async get(
    householdId: string,
    importId: string,
  ): Promise<BankImportPreviewDto> {
    // One query: a cancel in between would leave a pending import without rows.
    const em = this.em.fork();
    const found = await em.findOne(
      BankImport,
      { id: importId, household: householdId },
      {
        populate: ['created_by', 'transactions'],
        strategy: LoadStrategy.JOINED,
      },
    );
    if (!found) throw importNotFound(importId);
    if (found.status !== BankImportStatus.PENDING) {
      throw importNotPending(
        found.status,
        `A ${found.status} import has no preview`,
      );
    }

    const rows = found.transactions.getItems();
    const expenses = rows.filter(
      ({ type }) => type === BankTransactionType.EXPENSE,
    );
    const shops = await this.markets.findByNames(householdId, [
      ...new Set(expenses.map(({ raw_merchant }) => raw_merchant)),
    ]);
    const refs = await loadBatchRefs(
      em,
      householdId,
      expenses.map((row) => ({ amount: 0, ...suggestionOf(row) })),
    );
    const unasked = shopsToAsk(rows, shops).length;
    const askable =
      unasked > 0 &&
      (await em.count(Category, {
        household: householdId,
        deleted_at: null,
      })) > 0;
    return Object.assign(toImportDto(found, countByStatus(rows)), {
      currency: rows[0]?.currency ?? null,
      warnings: found.warnings,
      unasked_shops: askable ? unasked : 0,
      groups: toPreviewGroups(rows, shops, refs),
    });
  }
}
