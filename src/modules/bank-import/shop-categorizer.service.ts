import { Injectable } from '@nestjs/common';
import { AiGatewayService } from '../ai-gateway';
import type { CategoryNumbering } from '../bill';
import {
  type AskedShop,
  readAnswers,
  type Suggestion,
} from './shop-categories';
import { ShopCategorizeTask } from './shop-categorize.task';

/** Puts the question about a statement's shops to the AI (HAN-79). */
@Injectable()
export class ShopCategorizer {
  constructor(
    private readonly gateway: AiGatewayService,
    private readonly task: ShopCategorizeTask,
  ) {}

  /** One paid call; `userId` is whose daily budget it counts against. */
  async suggest(
    asked: AskedShop[],
    numbering: CategoryNumbering,
    by: { userId: string; householdId: string },
  ): Promise<Suggestion[]> {
    const { data } = await this.gateway.run(
      this.task,
      {
        shops: asked.map(({ name }, index) => ({ n: index + 1, name })),
        subcategories: numbering.subcategories,
        categories: numbering.categories,
      },
      by,
    );
    return readAnswers(asked, data.answers, numbering);
  }
}
