import type { Category } from '../../entities/category.entity';
import { toCategoryGroupRef } from '../category-group';
import type { CategoryBaseResponseDto } from './dto/category-base-response.dto';

/** The category without its sub-categories; its group must be populated. */
export function toCategoryBase(category: Category): CategoryBaseResponseDto {
  return {
    id: category.id,
    name: category.name,
    description: category.description,
    group: toCategoryGroupRef(category.group),
    created_at: category.created_at,
    updated_at: category.updated_at,
  };
}
