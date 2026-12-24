import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { createMikroOrmConfig } from './mikro-orm.config';
import { redisConnectionOptions } from './config/redis';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './modules/auth/auth.module';
import { MailModule } from './modules/mail/mail.module';
import { CategoryModule } from './modules/category/category.module';
import { CategoryGroupModule } from './modules/category-group/category-group.module';
import { SubCategoryModule } from './modules/sub-category/sub-category.module';
import { StorageModule } from './modules/storage/storage.module';
import { AiGatewayModule } from './modules/ai-gateway/ai-gateway.module';
import { AnthropicProvider } from './modules/ai-gateway';
import { OpenAiProvider } from './modules/ai-gateway';
import { DeepSeekProvider } from './modules/ai-gateway';
import { BankImportModule } from './modules/bank-import/bank-import.module';
import { BillModule } from './modules/bill/bill.module';
import { BillBatchModule } from './modules/bill/batch/bill-batch.module';
import { MarketModule } from './modules/market/market.module';
import { HouseholdModule } from './modules/household/household.module';
import { RetentionModule } from './modules/retention/retention.module';
import { ExchangeRateModule } from './modules/exchange-rate/exchange-rate.module';
import { CategoryLimitModule } from './modules/category-limit/category-limit.module';
import { HealthModule } from './modules/health/health.module';

export const APP_THROTTLERS = [{ name: 'default', ttl: 60_000, limit: 100 }];

@Module({
  imports: [
    MikroOrmModule.forRootAsync({ useFactory: createMikroOrmConfig }),
    ScheduleModule.forRoot(),
    MailModule,
    AuthModule,
    CategoryModule,
    CategoryGroupModule,
    SubCategoryModule,
    StorageModule,
    AiGatewayModule.forRoot({
      providers: [AnthropicProvider, OpenAiProvider, DeepSeekProvider],
    }),
    // Before BillModule: Express matches routes in registration order, and
    // BillController's GET bills/:id would otherwise catch GET bills/events.
    BillBatchModule.register(),
    BillModule,
    BankImportModule,
    MarketModule,
    HouseholdModule,
    RetentionModule,
    ExchangeRateModule,
    CategoryLimitModule,
    HealthModule,
    ThrottlerModule.forRootAsync({
      useFactory: () => ({
        throttlers: APP_THROTTLERS,
        storage: new ThrottlerStorageRedisService(redisConnectionOptions()),
      }),
    }),
  ],
  controllers: [AppController],
  providers: [AppService, { provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
