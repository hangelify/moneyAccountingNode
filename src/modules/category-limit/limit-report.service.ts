import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { todayIsoDate } from '../../common/utils/calendar-date';
import {
  limitPeriodEnd,
  limitPeriodStart,
} from '../../common/utils/period-range';
import { ExchangeRateService } from '../exchange-rate';
import { billRateDays, fetchUnconverted, UnconvertedDto } from '../bill';
import {
  buildLimitReport,
  ChainPeriod,
  chainPeriods,
  LimitRowFigures,
  ReportTargetInfo,
  SpentRow,
} from './limit-report';
import {
  BaseLimitKey,
  convertBaseLimits,
  fetchSpent,
  readCurrency,
  readLimits,
  VersionRow,
} from './limit-report.queries';
import {
  assertLimitAt,
  CarryStopKey,
  deleteCarryStop,
  insertCarryStop,
} from './carry-stops';
import type {
  LimitReportCategoryDto,
  LimitReportDto,
  LimitReportGroupDto,
} from './dto/limit-report.dto';
import type { SetCarryOverDto } from './dto/carry-over.dto';
import { type LimitTarget, targetKey } from './limit-target';

/** What the report reads once the rates are loaded. */
interface Facts {
  currency: Currency;
  baseLimits: Map<string, string | null>;
  spent: SpentRow[];
  unconverted: UnconvertedDto[];
}

/** Spending against category limits of one period, with carry-over. */
@Injectable()
export class LimitReportService {
  constructor(
    private readonly em: EntityManager,
    private readonly exchangeRates: ExchangeRateService,
  ) {}

  async report(
    householdId: string,
    type: LimitPeriodType,
    date?: string,
    now: Date = new Date(),
  ): Promise<LimitReportDto> {
    const today = todayIsoDate(now);
    const day = date ?? today;
    const start = limitPeriodStart(type, day);
    const end = limitPeriodEnd(type, day);

    const limits = await this.em
      .fork()
      .transactional((tx) => readLimits(tx, householdId, { start, end }));

    const chains = chainPeriods(type, start, limits.versions, limits.stops);
    const chainStart = [...chains.values()].reduce(
      (min, chain) =>
        chain[0] && chain[0].period_start < min ? chain[0].period_start : min,
      start,
    );

    // Rates first, so the queries below see the days just saved: the bill
    // days and the foreign base-limit days, at most 10 fetches in all.
    const need = await billRateDays(this.em.getConnection(), householdId, {
      start: chainStart,
      end,
    });
    const days = [
      ...need.dates,
      ...foreignBaseLimits(chains, need.currency, today).map((k) => k.day),
    ];
    if (days.length > 0) {
      await this.exchangeRates.ensureDays(days, { max: 10 });
    }

    const { currency, baseLimits, spent, unconverted } = await this.readFacts(
      { householdId, type, today },
      { start, end },
      chains,
    );

    return buildLimitReport({
      type,
      start,
      end,
      currency,
      chains,
      versions: limits.versions,
      targets: targetInfo(limits.versions),
      baseLimits,
      spent,
      stops: limits.stops,
      unconverted,
    });
  }

  /**
   * Marks (`carry_over: false`) or unmarks the period "do not carry over";
   * both idempotent. Returns the category's row of the period the marked one
   * carries to (any period type), or the marked row when it carries nowhere.
   */
  // eslint-disable-next-line max-params -- сигнатура задана планом HAN-25; `now` подменяют тесты
  setCarryOver(
    householdId: string,
    userId: string,
    categoryId: string,
    dto: SetCarryOverDto,
    now: Date = new Date(),
  ): Promise<LimitReportCategoryDto> {
    return this.markCarry(
      { householdId, userId, dto, now },
      { type: 'category', id: categoryId },
      (r) => r.categories,
    );
  }

  /** `setCarryOver` of a group's limit (HAN-197); returns the group's row. */
  // eslint-disable-next-line max-params -- как у setCarryOver; `now` подменяют тесты
  setGroupCarryOver(
    householdId: string,
    userId: string,
    groupId: string,
    dto: SetCarryOverDto,
    now: Date = new Date(),
  ): Promise<LimitReportGroupDto> {
    return this.markCarry(
      { householdId, userId, dto, now },
      { type: 'group', id: groupId },
      (r) => r.groups,
    );
  }

  /**
   * Marks or unmarks the target's period; returns its row, found in `rows`
   * of a report, of the period the marked one carries to, else of the marked.
   */
  private async markCarry<
    Row extends LimitRowFigures & { target: LimitTarget },
  >(
    request: {
      householdId: string;
      userId: string;
      dto: SetCarryOverDto;
      now: Date;
    },
    target: LimitTarget,
    rows: (report: LimitReportDto) => Row[],
  ): Promise<Row> {
    const { householdId, userId, dto, now } = request;
    const type = dto.period_type;
    const periodStart = dto.period_start;
    if (periodStart !== limitPeriodStart(type, periodStart)) {
      throw new BadRequestException(
        `period_start ${periodStart} is not the start of a ${type} period`,
      );
    }
    if (periodStart > todayIsoDate(now)) {
      throw new BadRequestException(
        `period_start ${periodStart} is a future period`,
      );
    }

    const key: CarryStopKey = {
      householdId,
      target,
      periodType: type,
      periodStart,
    };
    await this.em.fork().transactional(async (tx) => {
      await assertLimitAt(tx, key);
      if (dto.carry_over) {
        await deleteCarryStop(tx, key);
      } else {
        await insertCarryStop(tx, key, userId);
      }
    });

    const rowOf = async ([periodType, start]: [
      LimitPeriodType,
      string,
    ]): Promise<Row> => {
      const report = await this.report(householdId, periodType, start, now);
      const found = rows(report).find(
        (r) => r.target.type === target.type && r.target.id === target.id,
      );
      if (found) return found;
      throw new InternalServerErrorException(
        `${targetKey(target)} is not in the ${periodType} report of ${start}`,
      );
    };
    const marked = await rowOf([type, periodStart]);
    const next = marked.carries_to;
    return next ? rowOf([next.period_type, next.period_start]) : marked;
  }

  /**
   * In one read transaction: the household currency, the base limits in it,
   * spending of each period type of the chains over its range, and the
   * unconverted bills of the report period.
   */
  private readFacts(
    scope: { householdId: string; type: LimitPeriodType; today: string },
    range: { start: string; end: string },
    chains: Map<string, ChainPeriod[]>,
  ): Promise<Facts> {
    const { householdId, type, today } = scope;
    const source = this.exchangeRates.source;
    return this.em.fork().transactional(async (tx) => {
      // A long chain hashes many (category, sub-category, period) groups.
      await tx
        .getConnection()
        .execute(
          `SET LOCAL work_mem = '16MB'`,
          [],
          'run',
          tx.getTransactionContext(),
        );
      const currency = await readCurrency(tx, householdId);
      const converted = await convertBaseLimits(
        tx,
        { source, householdId },
        foreignBaseLimits(chains, currency, today),
      );
      const spent: SpentRow[] = [];
      for (const [periodType, spentRange] of spentRanges(type, range, chains)) {
        spent.push(
          ...(await fetchSpent(
            tx,
            { source, householdId, type: periodType },
            spentRange,
          )),
        );
      }
      const unconverted = await fetchUnconverted(
        tx.getConnection(),
        source,
        householdId,
        range.start,
        range.end,
        undefined,
        tx.getTransactionContext(),
      );
      return {
        currency,
        baseLimits: baseLimits(chains, currency, converted),
        spent,
        unconverted,
      };
    });
  }
}

/**
 * The range to read spending of, per period type of the chains: from the
 * earliest start to the latest end of its periods. The report type always
 * covers at least `[start, end)`, for the facts and `other_spent`.
 */
function spentRanges(
  type: LimitPeriodType,
  range: { start: string; end: string },
  chains: Map<string, ChainPeriod[]>,
): Map<LimitPeriodType, { start: string; end: string }> {
  const ranges = new Map([[type, { ...range }]]);
  for (const p of [...chains.values()].flat()) {
    const periodType = p.version.period_type;
    const end = limitPeriodEnd(periodType, p.period_start);
    const r = ranges.get(periodType);
    if (!r) {
      ranges.set(periodType, { start: p.period_start, end });
      continue;
    }
    if (p.period_start < r.start) r.start = p.period_start;
    if (end > r.end) r.end = end;
  }
  return ranges;
}

const baseKey = (p: ChainPeriod): string => `${p.version.id}|${p.period_start}`;

/** Chain periods whose version is not in the household currency. */
function foreignBaseLimits(
  chains: Map<string, ChainPeriod[]>,
  currency: Currency,
  today: string,
): BaseLimitKey[] {
  return [...chains.values()].flat().flatMap((p) =>
    p.version.currency === currency
      ? []
      : [
          {
            key: baseKey(p),
            amount: p.version.amount,
            currency: p.version.currency,
            // A future period converts at today's rate.
            day: p.period_start < today ? p.period_start : today,
          },
        ],
  );
}

/** Base limits in household currency; null when no rate is saved. */
function baseLimits(
  chains: Map<string, ChainPeriod[]>,
  currency: Currency,
  converted: Map<string, string | null>,
): Map<string, string | null> {
  const result = new Map<string, string | null>();
  for (const p of [...chains.values()].flat()) {
    const key = baseKey(p);
    result.set(
      key,
      p.version.currency === currency
        ? p.version.amount
        : (converted.get(key) ?? null),
    );
  }
  return result;
}

function targetInfo(versions: VersionRow[]): Map<string, ReportTargetInfo> {
  return new Map(
    versions.map((v) => [
      targetKey(v.target),
      { target: v.target, name: v.name, archived: v.archived },
    ]),
  );
}
