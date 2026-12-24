import { Module } from '@nestjs/common';
import { BankImportService } from './bank-import.service';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';

@Module({
  providers: [BankImportService, BankTransactionDedupService],
})
export class BankImportModule {}
