import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Household } from '../../entities/household.entity';
import { HouseholdMember } from '../../entities/household-member.entity';
import { BankImportController } from './bank-import.controller';
import { BankImportService } from './bank-import.service';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';

@Module({
  // For HouseholdMemberGuard.
  imports: [MikroOrmModule.forFeature([Household, HouseholdMember])],
  controllers: [BankImportController],
  providers: [BankImportService, BankTransactionDedupService],
})
export class BankImportModule {}
