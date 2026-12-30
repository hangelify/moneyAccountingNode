import { ApiProperty } from '@nestjs/swagger';
import type {
  StatementTotal,
  StatementWarning,
} from '../../../types/bank-statement-warning';

const WARNING_KINDS: StatementWarning['kind'][] = [
  'unread_row',
  'total_mismatch',
  'total_missing',
];
const TOTALS: StatementTotal[] = ['out', 'in', 'fee'];

export class StatementWarningDto {
  @ApiProperty({
    enum: WARNING_KINDS,
    description:
      'unread_row: a line that is in no group (page, text); total_mismatch: the rows do not add up to the total the bank printed (total, expected, actual); total_missing: the bank printed no such total (total)',
  })
  kind!: StatementWarning['kind'];

  @ApiProperty({ required: false, example: 3 })
  page?: number;

  @ApiProperty({ required: false, description: 'As the bank printed it' })
  text?: string;

  @ApiProperty({ required: false, enum: TOTALS })
  total?: StatementTotal;

  @ApiProperty({
    required: false,
    example: '26932.60',
    description: 'As the bank printed it',
  })
  expected?: string;

  @ApiProperty({
    required: false,
    example: '24422.57',
    description: 'The sum of the rows that were read',
  })
  actual?: string;
}
