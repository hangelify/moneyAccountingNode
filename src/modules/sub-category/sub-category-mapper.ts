import type { SubCategory } from '../../entities/sub-category.entity';
import { toCategoryGroupRef } from '../category-group';
import type { SubCategoryResponseDto } from './dto/sub-category-response.dto';

/** The sub-category; its category and that category's group must be populated. */
export function toSubCategoryDto(
  subCategory: SubCategory,
): SubCategoryResponseDto {
  return {
    id: subCategory.id,
    name: subCategory.name,
    description: subCategory.description,
    category_id: subCategory.category.id,
    category_name: subCategory.category.name,
    group: toCategoryGroupRef(subCategory.category.group),
    created_at: subCategory.created_at,
    updated_at: subCategory.updated_at,
  };
}
