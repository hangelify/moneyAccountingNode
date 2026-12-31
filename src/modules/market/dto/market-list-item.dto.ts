import { ApiProperty } from '@nestjs/swagger';
import { MarketCategoryDto } from './market-category.dto';
import { MarketResponseDto } from './market-response.dto';

export class MarketListItemDto extends MarketResponseDto {
  @ApiProperty({
    type: MarketCategoryDto,
    nullable: true,
    description:
      'The category the shop remembers for bank expenses; null without a live one',
  })
  category!: MarketCategoryDto | null;
}
