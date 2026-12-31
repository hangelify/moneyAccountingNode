import { ApiProperty } from '@nestjs/swagger';
import { Currency } from '../../../types/currency.enum';

/** The household of a statement, for the members of it. */
class StatementHouseholdDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  id!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Family' })
  name!: string | null;
}

/** What the bank statement says about a bill (HAN-280). */
export class BillBankTransactionDto {
  @ApiProperty({
    example: '2026-06-05',
    description: 'Day of the operation, YYYY-MM-DD',
  })
  operation_date!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2026-06-07',
    description:
      'Day the bank processed it, YYYY-MM-DD; null when the statement does not give one',
  })
  booking_date!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '1234',
    description:
      'Last 4 characters of the account or card number; null when the statement does not give one or belongs to another household',
  })
  account_mask!: string | null;

  @ApiProperty({
    example: '-55.69',
    description:
      'Signed amount on the account, as a string: negative is a charge, positive a credit',
  })
  amount!: string;

  @ApiProperty({ enum: Currency, description: 'Currency of amount' })
  currency!: Currency;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '-2.80',
    description:
      'Signed amount in the currency of the purchase, as a string: negative is a charge; null when the statement does not give one',
  })
  original_amount!: string | null;

  @ApiProperty({
    enum: Currency,
    nullable: true,
    description: 'Currency of original_amount; null without one',
  })
  original_currency!: Currency | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'LINELLA 222',
    description:
      'Text of the operation as printed by the bank; null for anything but an expense and when the statement belongs to another household',
  })
  raw_merchant!: string | null;

  @ApiProperty({
    description:
      'true: the operation was linked to a bill that existed before, and unlink-bank-transaction undoes it; false: a bank expense was made from it',
  })
  linked!: boolean;

  @ApiProperty({
    type: StatementHouseholdDto,
    nullable: true,
    description:
      "The household of the statement when it is not the bill's: the bill was moved. id and name are null for a user who is not a member of it, and when it is deleted. null when the statement is of the bill's household",
  })
  other_household!: StatementHouseholdDto | null;
}
