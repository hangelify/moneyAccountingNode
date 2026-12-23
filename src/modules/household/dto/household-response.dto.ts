import { ApiProperty } from '@nestjs/swagger';
import { Currency } from '../../../types/currency.enum';

export class HouseholdMemberDto {
  @ApiProperty({ format: 'uuid' })
  user_id!: string;

  @ApiProperty({ example: 'jane@example.com' })
  email!: string;

  @ApiProperty({ example: 'Jane' })
  first_name!: string;

  @ApiProperty({ example: 'Doe' })
  last_name?: string;

  @ApiProperty({ enum: ['owner', 'member'] })
  role!: 'owner' | 'member';

  @ApiProperty({ type: Date })
  joined_at!: Date;
}

export class HouseholdResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    example: 'Family Budget',
    description:
      "The caller's own name for the household if they set one, else original_name",
  })
  name!: string;

  @ApiProperty({
    example: 'Family Budget',
    description: 'The name the owner set, the same for every member',
  })
  original_name!: string;

  @ApiProperty({ enum: Currency, example: Currency.EUR })
  currency!: Currency;

  @ApiProperty({ type: Date })
  created_at!: Date;

  @ApiProperty({ example: 2 })
  member_count!: number;

  @ApiProperty({
    enum: ['owner', 'member'],
    description: "The caller's role in this household",
  })
  role!: 'owner' | 'member';

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The household this one was copied from when its owner deleted a shared household; null otherwise',
  })
  copied_from!: string | null;
}

export class HouseholdListItemDto extends HouseholdResponseDto {
  @ApiProperty({
    example: 12,
    description:
      'Confirmed and draft bills, not deleted: for the confirmation before deleting the household',
  })
  bill_count!: number;
}

export class HouseholdRevisionDto {
  @ApiProperty({
    example: 42,
    description:
      'Grows on every change of the household budget data (limits, groups, categories, bills, markets, members). Compare for equality only.',
  })
  revision!: number;
}

export class HouseholdDetailResponseDto extends HouseholdResponseDto {
  @ApiProperty({ type: [HouseholdMemberDto] })
  members!: HouseholdMemberDto[];

  @ApiProperty({
    example: 42,
    description:
      'The budget revision, as GET /households/{hid}/revision returns it',
  })
  revision!: number;
}

export class InviteResponseDto {
  @ApiProperty({ example: 'abc123...' })
  token!: string;

  @ApiProperty({ example: 'https://app.example.com/invite/abc123...' })
  invite_url!: string;

  @ApiProperty({ type: Date })
  expires_at!: Date;
}

export class InviteListItemDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'jane@example.com' })
  invitee_email!: string;

  @ApiProperty({
    enum: ['pending', 'accepted', 'revoked', 'expired'],
    description: '"expired" is a pending invite past its expires_at',
  })
  status!: 'pending' | 'accepted' | 'revoked' | 'expired';

  @ApiProperty({ type: Date })
  expires_at!: Date;

  @ApiProperty({ type: Date })
  created_at!: Date;
}
