import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Household } from '../../entities/household.entity';
import { HouseholdMember } from '../../entities/household-member.entity';
import { BillModule } from '../bill/bill.module';
import { MarketModule } from '../market/market.module';
import { BankImportController } from './bank-import.controller';
import { BankImportService } from './bank-import.service';
import { BankImportCategorizeController } from './bank-import-categorize.controller';
import { BankImportCategorizeService } from './bank-import-categorize.service';
import { BankImportConfirmService } from './bank-import-confirm.service';
import { BankImportPreviewService } from './bank-import-preview.service';
import { BankImportUploadService } from './bank-import-upload.service';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import { BankUnlinkController } from './bank-unlink.controller';
import { BankUnlinkService } from './bank-unlink.service';
import { ConfirmPlanner } from './confirm-planner.service';
import { ConfirmWriter } from './confirm-writer.service';
import { ShopCategorizeTask } from './shop-categorize.task';
import { ShopCategorizer } from './shop-categorizer.service';
import { StatementSaver } from './statement-saver.service';
import { StatementParser } from './statement/statement-parser';

@Module({
  imports: [
    // For HouseholdMemberGuard.
    MikroOrmModule.forFeature([Household, HouseholdMember]),
    BillModule,
    MarketModule,
  ],
  controllers: [
    BankImportController,
    BankImportCategorizeController,
    BankUnlinkController,
  ],
  providers: [
    BankImportService,
    BankImportCategorizeService,
    BankImportConfirmService,
    BankImportPreviewService,
    BankImportUploadService,
    BankTransactionDedupService,
    BankUnlinkService,
    ConfirmPlanner,
    ConfirmWriter,
    ShopCategorizer,
    ShopCategorizeTask,
    StatementParser,
    StatementSaver,
  ],
})
export class BankImportModule {}
