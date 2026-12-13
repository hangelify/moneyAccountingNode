import { Injectable } from '@nestjs/common';
import { AiGatewayService } from '../ai-gateway';
import type { AiTaskResult } from '../ai-gateway';
import { BillParserTask } from './tasks/bill-parser.task';
import { BillParseCategorizeTask } from './tasks/bill-parse-categorize.task';
import { ParsedBill } from './tasks/schemas/parsed-bill.schema';
import { ParsedAndCategorizedBill } from './tasks/schemas/parsed-and-categorized-bill.schema';

export interface SubCategoryInfo {
  id: string;
  category_name: string;
  sub_category_name: string;
}

export interface CategoryInfo {
  id: string;
  name: string;
}

/** What the model may categorize an item into. */
export interface CategoryLists {
  subcategories: SubCategoryInfo[];
  categories: CategoryInfo[];
}

/** Who the AI call is made for: budget user and data-owning household. */
export interface AiCallOwner {
  userId: string;
  householdId: string;
}

@Injectable()
export class BillAiOrchestrator {
  constructor(
    private readonly gateway: AiGatewayService,
    private readonly parser: BillParserTask,
    private readonly parseCategorize: BillParseCategorizeTask,
  ) {}

  async parseAndCategorize(
    image: Buffer,
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp',
    owner: AiCallOwner,
    { subcategories, categories }: CategoryLists,
  ): Promise<AiTaskResult<ParsedAndCategorizedBill>> {
    return this.gateway.run(
      this.parseCategorize,
      { image, mediaType, subcategories, categories },
      owner,
    );
  }

  async parseOnly(
    image: Buffer,
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp',
    owner: AiCallOwner,
  ): Promise<AiTaskResult<ParsedBill>> {
    return this.gateway.run(this.parser, { image, mediaType }, owner);
  }
}
