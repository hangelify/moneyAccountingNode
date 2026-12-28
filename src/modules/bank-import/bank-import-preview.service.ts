import { ConflictException, Injectable } from '@nestjs/common';
import { EntityManager, LoadStrategy } from '@mikro-orm/core';
import { BankImport } from '../../entities/bank-import.entity';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { MarketService } from '../market';
import { importNotFound } from './bank-import.errors';
import { countByStatus, toImportDto } from './bank-import.mapper';
import { toPreviewGroups } from './bank-import-preview';
import type { BankImportPreviewDto } from './dto/bank-import-preview.dto';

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
    const found = await this.em.fork().findOne(
      BankImport,
      { id: importId, household: householdId },
      {
        populate: ['created_by', 'transactions'],
        strategy: LoadStrategy.JOINED,
      },
    );
    if (!found) throw importNotFound(importId);
    if (found.status !== BankImportStatus.PENDING) {
      throw new ConflictException({
        statusCode: 409,
        message: `A ${found.status} import has no preview`,
        reason: 'not_pending',
        status: found.status,
      });
    }

    const rows = found.transactions.getItems();
    const expenses = rows.filter(
      ({ type }) => type === BankTransactionType.EXPENSE,
    );
    const shops = await this.markets.findByNames(householdId, [
      ...new Set(expenses.map(({ raw_merchant }) => raw_merchant)),
    ]);
    return Object.assign(toImportDto(found, countByStatus(rows)), {
      currency: rows[0]?.currency ?? null,
      warnings: found.warnings,
      groups: toPreviewGroups(rows, shops),
    });
  }
}
