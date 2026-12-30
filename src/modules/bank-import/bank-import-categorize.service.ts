import {
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { EntityManager, LockMode } from '@mikro-orm/core';
import { BankImport } from '../../entities/bank-import.entity';
import { Category } from '../../entities/category.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import { type CategoryNumbering, numberCategories } from '../bill';
import { MarketService } from '../market';
import { BankImportPreviewService } from './bank-import-preview.service';
import { errorLabel } from './bank-import.errors';
import type { BankImportPreviewDto } from './dto/bank-import-preview.dto';
import { loadPendingImport, shopTexts } from './pending-import';
import {
  type AskedShop,
  MAX_SHOPS,
  shopsToAsk,
  type Suggestion,
} from './shop-categories';
import { ShopCategorizer } from './shop-categorizer.service';

interface ImportOf {
  householdId: string;
  /** Pays for the call from the daily budget. */
  userId: string;
  importId: string;
}

interface Question {
  asked: AskedShop[];
  numbering: CategoryNumbering;
}

/** A row the AI was asked about keeps its first answer. */
const SAVE = `
  update bank_transactions t
  set    category_id = s.category_id, sub_category_id = s.sub_category_id,
         category_confidence = s.confidence
  from   jsonb_to_recordset(?::jsonb)
           as s(id uuid, category_id uuid, sub_category_id uuid, confidence numeric)
  where  t.id = s.id and t.import_id = ? and t.category_confidence is null`;

/**
 * Asks the AI for the categories of the new shops of a pending statement
 * (HAN-79). The bank's text may name people, so it never gets into a log or
 * an error.
 */
@Injectable()
export class BankImportCategorizeService {
  private readonly log = new Logger(BankImportCategorizeService.name);
  /** The calls under way in this process, by household and import. */
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly em: EntityManager,
    private readonly markets: MarketService,
    private readonly previews: BankImportPreviewService,
    private readonly shops: ShopCategorizer,
  ) {}

  /** One call for up to MAX_SHOPS shops, then the preview with what it suggests. */
  async categorize(args: ImportOf): Promise<BankImportPreviewDto> {
    const { householdId, importId } = args;
    // Two requests at once pay for one answer. The household is in the key:
    // a member of another one must not wait for this import, but get a 404.
    const key = `${householdId} ${importId}`;
    let running = this.running.get(key);
    if (!running) {
      running = this.ask(args).finally(() => this.running.delete(key));
      this.running.set(key, running);
    }
    await running;
    return this.guard(importId, () => this.previews.get(householdId, importId));
  }

  /** Holds no transaction and no lock while the AI thinks. */
  private async ask({
    householdId,
    userId,
    importId,
  }: ImportOf): Promise<void> {
    const question = await this.guard(importId, () =>
      this.prepare(householdId, importId),
    );
    if (!question) return;
    const { asked, numbering } = question;
    const suggestions = await this.shops.suggest(asked, numbering, {
      userId,
      householdId,
    });
    await this.guard(importId, () => this.save(importId, suggestions));
  }

  /** Null when there is nothing to ask, or no category to choose from. */
  private async prepare(
    householdId: string,
    importId: string,
  ): Promise<Question | null> {
    const em = this.em.fork();
    const found = await loadPendingImport(
      em,
      householdId,
      importId,
      'takes no suggestions',
    );
    const rows = found.transactions.getItems();
    const shops = await this.markets.findByNames(householdId, shopTexts(rows));
    const asked = shopsToAsk(rows, shops).slice(0, MAX_SHOPS);
    if (asked.length === 0) return null;

    const live = { household: householdId, deleted_at: null };
    const categories = await em.find(Category, live);
    if (categories.length === 0) return null;
    const subCategories = await em.find(
      SubCategory,
      { deleted_at: null, category: live },
      { populate: ['category'] },
    );
    return { asked, numbering: numberCategories(categories, subCategories) };
  }

  /** Writes nothing once the import is confirmed or cancelled. */
  private async save(
    importId: string,
    suggestions: Suggestion[],
  ): Promise<void> {
    await this.em.fork().transactional(async (tx) => {
      const found = await tx.findOne(
        BankImport,
        { id: importId },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (found?.status !== BankImportStatus.PENDING) return;
      await tx
        .getConnection()
        .execute(
          SAVE,
          [JSON.stringify(suggestions), importId],
          'run',
          tx.getTransactionContext(),
        );
    });
  }

  /** Runs database work; an error of it may quote the bank's text. */
  private async guard<T>(importId: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.log.error(
        `Bank import ${importId} got no categories: ${errorLabel(err)}`,
      );
      // Without a cause, which would bring the message along.
      throw new InternalServerErrorException(
        'The shops could not be categorized',
      );
    }
  }
}
