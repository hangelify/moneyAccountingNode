import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  ValidateNested,
} from 'class-validator';
import { ManualBatchPartDto } from '../../bill';

const MAX_DECISIONS = 5000;
const MAX_SHOPS = 5000;
const MIN_PARTS = 2;
const MAX_PARTS = 20;
/** The length of a bill line's `raw_name`, where the name is kept. */
const MAX_NAME_LENGTH = 255;

export enum ImportAction {
  CREATE = 'create',
  SKIP = 'skip',
  RESTORE = 'restore',
  LINK = 'link',
}

/** Which of the two is counted when a row is linked to a bill. */
export enum LinkMain {
  BILL = 'bill',
  BANK = 'bank',
}

export class ImportSplitPartDto extends OmitType(ManualBatchPartDto, [
  'note',
] as const) {}

/** What the user decided about one row; null in an optional field is no field. */
export class ImportDecisionDto {
  @ApiProperty({ format: 'uuid', description: 'A row of this import' })
  @IsUUID()
  transaction_id!: string;

  @ApiProperty({
    enum: ImportAction,
    description:
      'create: a new expense becomes a bill; skip: any row stays without one; restore: a charge that is skipped or already_imported becomes a bill; link: a new expense is a bill of the household already, bill_id',
  })
  @IsEnum(ImportAction)
  action!: ImportAction;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'With link, and required there: any confirmed bill of the household without a bank operation, not only the candidate_bill of the preview. One bill takes one row',
  })
  @IsUUID()
  @IsOptional()
  bill_id?: string;

  @ApiPropertyOptional({
    enum: LinkMain,
    default: LinkMain.BILL,
    description:
      'With link only. bill: the bill stays as it is and only gets the operation. bank: the expense becomes a bill of the debited sum in the shop of the bill, which becomes its duplicate; undo it with unmark-duplicate',
  })
  @IsEnum(LinkMain)
  @IsOptional()
  main?: LinkMain;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'With create only: the bill of the household this expense is not, as candidate_bill. The two are not suggested as duplicates any more',
  })
  @IsUUID()
  @IsOptional()
  refused_bill_id?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "The bill's category; without one the category the shop remembers, else the one suggested in the preview. Not with split, no_category or skip",
  })
  @IsUUID()
  @IsOptional()
  category_id?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'With a category_id, one of its sub-categories. Not with split, no_category or skip',
  })
  @IsUUID()
  @IsOptional()
  sub_category_id?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "Manual group of the line, over the shop's category. Not with split or skip",
  })
  @IsUUID()
  @IsOptional()
  group_id?: string;

  @ApiPropertyOptional({
    type: [ImportSplitPartDto],
    minItems: MIN_PARTS,
    maxItems: MAX_PARTS,
    description:
      'One bill with a line per part. The parts sum to the amount of the bill: original_amount when original_currency differs from currency, else amount, without the sign. Not with skip',
  })
  @IsArray()
  @ArrayMinSize(MIN_PARTS)
  @ArrayMaxSize(MAX_PARTS)
  @ValidateNested({ each: true })
  @Type(() => ImportSplitPartDto)
  @IsOptional()
  split?: ImportSplitPartDto[];

  @ApiPropertyOptional({
    example: 'Аренда',
    maxLength: MAX_NAME_LENGTH,
    description:
      'Names a restored transfer or cash withdrawal, which needs a name, a category, a group or split. Only there',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, MAX_NAME_LENGTH)
  @IsOptional()
  name?: string;

  @ApiPropertyOptional({
    default: true,
    description:
      'false: the shop does not remember the category chosen here, or the suggested one, for its next statements',
  })
  @IsBoolean()
  @IsOptional()
  remember_category?: boolean;

  @ApiPropertyOptional({
    default: false,
    description:
      'true: the bill has no category, neither the one the shop remembers nor the suggested one, and the shop remembers no suggestion. A group_id may go with it; not with category_id, sub_category_id, split or skip',
  })
  @IsBoolean()
  @IsOptional()
  no_category?: boolean;
}

/** The shop of the household an unknown shop of the statement is (HAN-297). */
export class ImportShopDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'Any expense of the unknown shop; the choice is for all its expenses',
  })
  @IsUUID()
  transaction_id!: string;

  @ApiProperty({
    format: 'uuid',
    description: 'Any shop of the household, not only a similar one',
  })
  @IsUUID()
  market_id!: string;
}

export class ConfirmBankImportDto {
  @ApiProperty({
    type: [ImportDecisionDto],
    maxItems: MAX_DECISIONS,
    description:
      'At most one per row, may be empty. Without a decision a new row becomes a bill, the others stay as they are',
  })
  @IsArray()
  @ArrayMaxSize(MAX_DECISIONS)
  @ValidateNested({ each: true })
  @Type(() => ImportDecisionDto)
  decisions!: ImportDecisionDto[];

  @ApiPropertyOptional({
    type: [ImportShopDto],
    maxItems: MAX_SHOPS,
    nullable: true,
    description:
      'At most one per shop of unknown_shops. The bills go to the chosen shop, which remembers the name and its branches for the next statements. An unknown shop without an entry is created',
  })
  @IsArray()
  @ArrayMaxSize(MAX_SHOPS)
  @ValidateNested({ each: true })
  @Type(() => ImportShopDto)
  @IsOptional()
  shops?: ImportShopDto[] | null;
}
