import { ApiProperty } from '@nestjs/swagger';

export type DeleteHouseholdOutcome = 'deleted' | 'transferred' | 'copied';

export class HouseholdCopyDto {
  @ApiProperty({ format: 'uuid' })
  user_id!: string;

  @ApiProperty({ format: 'uuid' })
  household_id!: string;
}

export class DeleteHouseholdResponseDto {
  @ApiProperty({
    enum: ['deleted', 'transferred', 'copied'],
    description:
      'deleted: no other members; transferred: ownership handed to the only other member; copied: a copy was made for every member',
  })
  outcome!: DeleteHouseholdOutcome;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    type: String,
    description: 'Non-null only when outcome is transferred: the new owner',
  })
  transferred_to!: string | null;

  @ApiProperty({
    type: [HouseholdCopyDto],
    description: 'Non-empty only when outcome is copied, ordered by user_id',
  })
  copies!: HouseholdCopyDto[];
}
