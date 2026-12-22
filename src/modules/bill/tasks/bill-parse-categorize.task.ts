import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AiTask, TaskRequest } from '../../ai-gateway';
import { Capability } from '../../ai-gateway';
import {
  ParsedAndCategorizedBill,
  ParsedAndCategorizedBillSchema,
} from './schemas/parsed-and-categorized-bill.schema';
import { BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT } from './prompts';

const SubCategoryInfoSchema = z.object({
  n: z.number().int().positive(),
  category: z.string(),
  sub: z.string(),
});

const CategoryInfoSchema = z.object({
  n: z.number().int().positive(),
  category: z.string(),
});

const InputSchema = z.object({
  image: z.instanceof(Buffer),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  subcategories: z.array(SubCategoryInfoSchema),
  categories: z.array(CategoryInfoSchema),
});
type Input = z.infer<typeof InputSchema>;

@Injectable()
export class BillParseCategorizeTask extends AiTask<
  Input,
  ParsedAndCategorizedBill
> {
  readonly name = 'bill.parse-categorize';
  readonly requiredCapabilities = new Set<Capability>([
    'text',
    'vision',
    'json',
  ]);
  readonly inputSchema = InputSchema;
  readonly outputSchema = ParsedAndCategorizedBillSchema;
  override readonly temperature = 0;

  buildRequest(input: Input): Promise<TaskRequest> {
    const tail = 'Extract the bill data and categorize each item.';
    const treeHash = createHash('sha256')
      .update(
        JSON.stringify({
          subcategories: input.subcategories,
          categories: input.categories,
        }),
      )
      .digest('hex');
    return Promise.resolve({
      messages: [
        { role: 'system', text: BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT },
        {
          role: 'user',
          text:
            `Sub-categories (JSON; n = sub_category_id):\n${JSON.stringify(input.subcategories)}\n\n` +
            `Categories (JSON; n = category_id):\n${JSON.stringify(input.categories)}\n\n` +
            tail,
          images: [{ data: input.image, mediaType: input.mediaType }],
        },
      ],
      // The audit row keeps a fingerprint of the tree, not the tree itself.
      logMessages: [
        { role: 'system', text: BILL_PARSE_CATEGORIZE_SYSTEM_PROMPT },
        { role: 'user', text: `subcategory_tree_hash: ${treeHash}\n\n${tail}` },
      ],
    });
  }
}
