import { ApiProperty } from '@nestjs/swagger';
import { BillListItemDto } from './bill-response.dto';

/** A bill in the batch answer: a resend also returns the bills deleted since. */
export class ManualBatchBillDto extends BillListItemDto {
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'Set when the bill was deleted after the first submit; null otherwise',
  })
  deleted_at!: string | null;
}

export class ManualBatchResponseDto {
  @ApiProperty({ format: 'uuid' })
  client_batch_id!: string;

  @ApiProperty({
    type: [ManualBatchBillDto],
    description:
      'One bill per row, in row order; on a replay, the bills the first submit saved',
  })
  bills!: ManualBatchBillDto[];
}

export class ManualBatchRowErrorDto {
  @ApiProperty({ example: 2, description: 'The row, from 0' })
  index!: number;

  @ApiProperty({ example: 'category_id' })
  field!: string;

  @ApiProperty({ example: 'Category not found' })
  message!: string;
}

export class ManualBatchErrorResponseDto {
  @ApiProperty({ example: 400 })
  statusCode!: number;

  @ApiProperty({ example: 'Some rows are invalid' })
  message!: string;

  @ApiProperty({ type: [ManualBatchRowErrorDto] })
  errors!: ManualBatchRowErrorDto[];
}

/** A 400 from the validation pipe: one message per failed rule. */
export class ValidationErrorResponseDto {
  @ApiProperty({ example: 400 })
  statusCode!: number;

  @ApiProperty({
    type: [String],
    example: ['rows.1.amount must be a positive number'],
  })
  message!: string[];

  @ApiProperty({ example: 'Bad Request' })
  error!: string;
}
