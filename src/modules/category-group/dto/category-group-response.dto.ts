import { ApiProperty } from '@nestjs/swagger';

export class CategoryRefDto {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174000' })
  id!: string;

  @ApiProperty({ example: 'Bread' })
  name!: string;
}

/** The group of a category, in category and sub-category responses. */
export class CategoryGroupRefDto {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174000' })
  id!: string;

  @ApiProperty({ example: 'Groceries' })
  name!: string;
}

export class CategoryGroupDto {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174000' })
  id!: string;

  @ApiProperty({ example: 'Groceries' })
  name!: string;

  @ApiProperty({ example: 0 })
  sort_order!: number;

  @ApiProperty({
    description: "The app's stable key of a group it created; null for others",
    type: String,
    nullable: true,
    example: null,
  })
  template_key!: string | null;

  @ApiProperty({ type: Date, example: '2026-01-01T00:00:00.000Z' })
  created_at!: Date;

  @ApiProperty({ type: Date, example: '2026-01-01T00:00:00.000Z' })
  updated_at!: Date;
}

export class CategoryGroupWithCategoriesDto extends CategoryGroupDto {
  @ApiProperty({
    type: [CategoryRefDto],
    description: 'Live categories, by name',
  })
  categories!: CategoryRefDto[];
}

export class CategoryGroupListDto {
  @ApiProperty({
    type: [CategoryGroupWithCategoriesDto],
    description: 'Live groups by sort_order, then name',
  })
  groups!: CategoryGroupWithCategoriesDto[];

  @ApiProperty({
    type: [CategoryRefDto],
    description: 'Live categories in no group, by name',
  })
  ungrouped!: CategoryRefDto[];
}
