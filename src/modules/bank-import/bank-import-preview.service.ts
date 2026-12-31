import { Injectable } from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { Category } from '../../entities/category.entity';
import { BankLinkService, loadBatchRefs } from '../bill';
import { MarketService } from '../market';
import { countByStatus, toImportDto } from './bank-import.mapper';
import { type KnownShops, toPreviewGroups } from './bank-import-preview';
import { chargesOf } from './bill-charges';
import type {
  BankImportPreviewDto,
  UnknownShopDto,
} from './dto/bank-import-preview.dto';
import { loadPendingImport, shopTexts } from './pending-import';
import { shopsToAsk, suggestionOf } from './shop-categories';
import { unknownShops } from './unknown-shops';

/** What a pending import holds, before the user confirms it (HAN-78). */
@Injectable()
export class BankImportPreviewService {
  constructor(
    private readonly em: EntityManager,
    private readonly markets: MarketService,
    private readonly links: BankLinkService,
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
    // Looked for at every read: a bill may have changed since the last one.
    const matches = await this.links.findMatches(
      em,
      householdId,
      chargesOf(rows, shops),
    );
    return Object.assign(toImportDto(found, countByStatus(rows)), {
      currency: rows[0]?.currency ?? null,
      warnings: found.warnings,
      unasked_shops: askable ? unasked : 0,
      unknown_shops: await this.unknownShops(householdId, rows, shops),
      groups: toPreviewGroups(rows, shops, refs, matches),
    });
  }

  /** With the similar shops of the household; the choice is the user's. */
  private async unknownShops(
    householdId: string,
    rows: BankTransaction[],
    shops: KnownShops,
  ): Promise<UnknownShopDto[]> {
    const unknown = unknownShops(rows, shops);
    const similar = await this.markets.findSimilar(
      householdId,
      unknown.map(({ text }) => text),
    );
    return unknown.map(({ name, text, rowIds }) => ({
      name,
      row_ids: rowIds,
      similar: (similar.get(text) ?? []).map(({ category, ...shop }) => ({
        ...shop,
        category: category && { ...category, confidence: null },
      })),
    }));
  }
}
