// Public API of the category-limit module.
// Other modules import from here, never from files inside the module.
// The Nest module is not exported here: import it from ./<m>.module, so
// loading this barrel never pulls the module graph (and its cycles) in.

export type { LimitChange } from './limit-versions';
export { writeCategoryLimit, writeLimit } from './category-limit-write';
export { lockCategories } from './limit-target';
export { lockHouseholdLimits, settleMoveConflicts } from './limit-rule';
export { LimitConflictDto } from './dto/limit-conflict.dto';
export { ReplaceLimitIds } from './dto/replace-limit-ids';
export { CategoryLimitService } from './category-limit.service';
export {
  CategoryLimitDto,
  CreateCategoryLimitDto,
  UpdateCategoryLimitDto,
} from './dto/category-limit.dto';
export type {
  LimitReportCategoryDto,
  LimitReportDto,
  LimitReportGroupDto,
} from './dto/limit-report.dto';
