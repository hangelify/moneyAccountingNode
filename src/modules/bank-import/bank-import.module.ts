import { Module } from '@nestjs/common';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';

@Module({
  providers: [BankTransactionDedupService],
})
export class BankImportModule {}
