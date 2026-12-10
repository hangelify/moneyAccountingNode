import { PartialType } from '@nestjs/swagger';
import { CreateCategoryGroupDto } from './create-category-group.dto';

/** Name and/or position; the omitted fields stay as they are. */
export class UpdateCategoryGroupDto extends PartialType(
  CreateCategoryGroupDto,
) {}
