import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PossibleDuplicateDto } from './bill-duplicates.dto';

export class SubCategoryRefDto {
  @ApiProperty({
    format: 'uuid',
    example: '00000000-0000-0000-0000-000000000001',
  })
  id!: string;

  @ApiProperty({ example: 'bun' })
  name!: string;

  @ApiProperty({ example: 'Bread' })
  category_name!: string;
}

export class CategoryRefDto {
  @ApiProperty({
    format: 'uuid',
    example: '00000000-0000-0000-0000-000000000002',
  })
  id!: string;

  @ApiProperty({ example: 'Bread' })
  name!: string;
}

export class LineGroupRefDto {
  @ApiProperty({
    format: 'uuid',
    example: '00000000-0000-0000-0000-000000000003',
  })
  id!: string;

  @ApiProperty({ example: 'Groceries' })
  name!: string;

  @ApiProperty({
    description:
      "true: the group was picked for this line by hand; false: the group of the line's category",
  })
  manual!: boolean;
}

export class ParsedBillItemResponseDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Saved draft line; send it back in confirm to update the line in place',
  })
  id?: string;

  @ApiProperty({ example: 'BREAD' })
  name!: string;

  @ApiProperty({ nullable: true, example: 1 })
  quantity!: number | null;

  @ApiProperty({ enum: ['kg', 'g', 'l', 'ml', 'piece'], nullable: true })
  unit!: 'kg' | 'g' | 'l' | 'ml' | 'piece' | null;

  @ApiProperty({ nullable: true, example: 1.234 })
  weight_kg!: number | null;

  @ApiProperty({ nullable: true, example: 8.99 })
  price_per_kg!: number | null;

  @ApiProperty({ example: 1.2 })
  final_price!: number;

  @ApiProperty({ type: SubCategoryRefDto, nullable: true })
  sub_category!: SubCategoryRefDto | null;

  @ApiProperty({
    type: CategoryRefDto,
    nullable: true,
    description:
      "The line's category, set with or without a sub-category; null when the line has none. When saving a draft it is used only for a line without a sub-category",
  })
  category!: CategoryRefDto | null;

  @ApiProperty({
    type: LineGroupRefDto,
    nullable: true,
    description:
      "The line's group: its manual group, else its category's group; null with neither. Ignored when saving a draft",
  })
  group!: LineGroupRefDto | null;

  @ApiProperty({ minimum: 0, maximum: 1, example: 0.94 })
  category_confidence!: number;

  @ApiProperty({ required: false, example: 'Piece-priced bread product.' })
  category_reasoning?: string;
}

export class ParsedBillResponseDto {
  @ApiProperty({ format: 'uuid', description: 'UUID of the saved draft bill' })
  draft_id!: string;

  @ApiProperty({ nullable: true, example: 'Lidl' })
  market_name!: string | null;

  @ApiProperty({ nullable: true, example: '2026-05-07' })
  bill_date!: string | null;

  @ApiProperty({ nullable: true, example: 'EUR' })
  currency!: string | null;

  @ApiProperty({ nullable: true, example: 23.45 })
  total_amount!: number | null;

  @ApiProperty({ nullable: true, example: 'J403001234' })
  fiscal_register_id!: string | null;

  @ApiProperty({ nullable: true, example: '0042' })
  fiscal_receipt_number!: string | null;

  @ApiProperty({ nullable: true, example: '14:05' })
  purchase_time!: string | null;

  @ApiProperty({ type: [ParsedBillItemResponseDto] })
  items!: ParsedBillItemResponseDto[];
}

export class ParsePhotoResponseDto extends ParsedBillResponseDto {
  @ApiProperty({
    format: 'uuid',
    nullable: true,
    description:
      'Id of the audited AI request, for support and audit lookup; null for a re-uploaded photo whose AI request was purged',
  })
  request_id!: string | null;

  @ApiProperty({
    description:
      'True when this photo already had an open draft: that draft is returned and no AI call is made',
  })
  duplicate!: boolean;

  @ApiProperty({
    type: [PossibleDuplicateDto],
    description:
      'Confirmed bills of the household that may be the same purchase as this draft (same fiscal receipt, or same amount, currency and date; a bank expense also days apart, with a fee or a tip on top); empty when the receipt has no read date. Informational: nothing is blocked',
  })
  possible_duplicates!: PossibleDuplicateDto[];
}

/** Error body of the AI endpoints (see `aiErrorBody`); some add fields, e.g. `parsed`. */
export class AiErrorResponseDto {
  @ApiProperty({ example: 503 })
  statusCode!: number;

  @ApiProperty({ example: 'Service Unavailable' })
  error!: string;

  @ApiProperty({ example: 'AI providers are unavailable, try again later' })
  message!: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Id of the audited AI request; null when the request failed before the AI call was audited (auth, upload checks, limits)',
  })
  request_id!: string | null;
}
