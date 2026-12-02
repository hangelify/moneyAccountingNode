import { ApiProperty } from '@nestjs/swagger';

export type DeleteHouseholdOutcome = 'deleted' | 'transferred' | 'copied';

export class HouseholdCopyDto {
  @ApiProperty({ format: 'uuid' })
  user_id!: string;

  @ApiProperty({ format: 'uuid' })
  household_id!: string;
}

export class DeleteHouseholdResponseDto {
  @ApiProperty({ enum: ['deleted', 'transferred', 'copied'] })
  outcome!: DeleteHouseholdOutcome;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    type: String,
    description: 'New owner when outcome is transferred, otherwise null',
  })
  transferred_to!: string | null;

  @ApiProperty({
    type: [HouseholdCopyDto],
    description: 'Copies created for the members when outcome is copied',
  })
  copies!: HouseholdCopyDto[];
}
