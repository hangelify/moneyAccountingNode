// Public API of the category-group module.
// Other modules import from here, never from files inside the module.
// The Nest module is not exported here: import it from ./<m>.module, so
// loading this barrel never pulls the module graph (and its cycles) in.

export { changeCategoriesGroup } from './category-group-membership';
export { toCategoryGroupRef } from './category-group-ref';
export { CategoryGroupRefDto } from './dto/category-group-response.dto';
export type {
  CategoryGroupDto,
  CategoryGroupListDto,
} from './dto/category-group-response.dto';
