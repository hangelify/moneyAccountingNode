import { Injectable } from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import { Category } from '../../entities/category.entity';
import { loadBatchRefs } from '../bill';
import { MarketService } from '../market';
import { countByStatus, toImportDto } from './bank-import.mapper';
import { toPreviewGroups } from './bank-import-preview';
import type { BankImportPreviewDto } from './dto/bank-import-preview.dto';
import { loadPendingImport, shopTexts } from './pending-import';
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
    const em = this.em.fork();
    const found = await loadPendingImport(
      em,
      householdId,
      importId,
      'has no preview',
    );
    const rows = found.transactions.getItems();
    const shops = await this.markets.findByNames(householdId, shopTexts(rows));
    const refs = await loadBatchRefs(
      em,
      householdId,
      rows.map((row) => ({ amount: 0, ...suggestionOf(row) })),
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
