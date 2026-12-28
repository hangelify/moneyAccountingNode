import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Household } from '../../entities/household.entity';
import { HouseholdMember } from '../../entities/household-member.entity';
import { MarketModule } from '../market/market.module';
import { BankImportController } from './bank-import.controller';
import { BankImportService } from './bank-import.service';
import { BankImportPreviewService } from './bank-import-preview.service';
import { BankImportUploadService } from './bank-import-upload.service';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import { StatementSaver } from './statement-saver.service';
import { StatementParser } from './statement/statement-parser';

@Module({
  imports: [
    // For HouseholdMemberGuard.
    MikroOrmModule.forFeature([Household, HouseholdMember]),
    MarketModule,
  ],
  controllers: [BankImportController],
  providers: [
    BankImportService,
    BankImportPreviewService,
    BankImportUploadService,
    BankTransactionDedupService,
    StatementParser,
    StatementSaver,
  ],
})
export class BankImportModule {}
