import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { CategoryGroup } from '../../entities/category-group.entity';
import { Category } from '../../entities/category.entity';
import { Household } from '../../entities/household.entity';
import { HouseholdMember } from '../../entities/household-member.entity';
import { CategoryGroupController } from './category-group.controller';
import { CategoryGroupService } from './category-group.service';

@Module({
  imports: [
    MikroOrmModule.forFeature([
      CategoryGroup,
      Category,
      Household,
      HouseholdMember,
    ]),
  ],
  controllers: [CategoryGroupController],
  providers: [CategoryGroupService],
})
export class CategoryGroupModule {}
