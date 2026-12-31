import { ApiProperty } from '@nestjs/swagger';
import { MarketCategorySource } from '../../../types/market-category-source.enum';

/** A category as a row of a statement's preview has it. */
export class MarketCategoryDto {
  @ApiProperty({ format: 'uuid' })
  category_id!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  sub_category_id!: string | null;

  @ApiProperty({
    enum: MarketCategorySource,
    description: 'Who chose it for the shop',
  })
  source!: MarketCategorySource;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: null,
    description: 'Always null: the shop remembers the category',
  })
  confidence!: null;
}
