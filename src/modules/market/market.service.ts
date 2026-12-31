import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@mikro-orm/nestjs';
import { EntityRepository, EntityManager, sql } from '@mikro-orm/core';
import { uuids } from '../../common/utils/uuid-array';
import { Market } from '../../entities/market.entity';
import { MarketName } from '../../entities/market-name.entity';
import { Household } from '../../entities/household.entity';
import { MarketNameSource } from '../../types/market-name-source.enum';
import { CreateMarketDto } from './dto/create-market.dto';
import { UpdateMarketDto } from './dto/update-market.dto';
import type { MarketListItemDto } from './dto/market-list-item.dto';
import { MarketResponseDto } from './dto/market-response.dto';
import {
  type MarketCategoryWrite,
  writeMarketCategory,
} from './market-category';
import {
  execRows,
  type FoundMarket,
  holdLiveMarkets,
  listNamedMarkets,
  lockMarketNames,
  lookupMarkets,
  marketCategories,
  type MarketCategory,
  type NameLink,
  recordName,
  recordNames,
  toStoredName,
} from './market-names';
import { rankSimilar, type SimilarMarket } from './similar-markets';

@Injectable()
export class MarketService {
  constructor(
    @InjectRepository(Market)
    private readonly marketRepository: EntityRepository<Market>,
    private readonly em: EntityManager,
  ) {}

  /**
   * Keeps the name as typed. A key another market has stays with it, so this
   * one is found by its own name only.
   */
  async createMarket(
    householdId: string,
    dto: CreateMarketDto,
  ): Promise<MarketResponseDto> {
    return this.em.transactional(async (em) => {
      await lockMarketNames(em, householdId);
      await this.assertNameFree(em, householdId, dto.name);
      const market = new Market();
      market.name = dto.name;
      market.city = dto.city;
      market.country = dto.country;
      market.address = dto.address;
      market.household = em.getReference(Household, householdId);
      await em.persist(market).flush();
      await recordName(em, {
        householdId,
        marketId: market.id,
        name: dto.name,
        source: MarketNameSource.MANUAL,
      });
      return this.toDto(market);
    });
  }

  /**
   * The household's live market of this name (HAN-74): the market called so,
   * else the one with this name or its key among its names, else a new one
   * with the details given. "Linella 222" finds or creates "Linella" and
   * becomes one of its names. Runs in the caller's transaction. Leave blank
   * bank names out: they name no market.
   */
  async findOrCreate(
    em: EntityManager,
    householdId: string,
    dto: { name: string; city?: string; country?: string; address?: string },
    source: MarketNameSource = MarketNameSource.MANUAL,
  ): Promise<Market> {
    const known = await this.lookup(em, householdId, dto.name);
    if (known?.recorded) {
      const id = known.market_id;
      const live = await holdLiveMarkets(em, householdId, [id]);
      if (live.has(id)) return em.findOneOrFail(Market, id);
      // Merged away meanwhile: the name leads to another market now.
    }

    await lockMarketNames(em, householdId);
    const found = await this.lookup(em, householdId, dto.name);
    const id = found?.market_id ?? (await this.insert(em, householdId, dto));
    await recordName(em, { householdId, marketId: id, name: dto.name, source });
    return em.findOneOrFail(Market, id);
  }

  /** Which of these markets a bill may take, held until `em`'s transaction ends. */
  holdLive(
    em: EntityManager,
    householdId: string,
    ids: string[],
  ): Promise<Set<string>> {
    return holdLiveMarkets(em, householdId, ids);
  }

  /**
   * The live market of each name, with its own name and the category it
   * remembers (HAN-73): nothing is written. Unknown and blank names are
   * absent. Reads in the caller's transaction when given `em`.
   */
  async findByNames(
    householdId: string,
    names: string[],
    em: EntityManager = this.em,
  ): Promise<
    Map<
      string,
      { market_id: string; name: string; category: MarketCategory | null }
    >
  > {
    const found = await lookupMarkets(em, householdId, names);
    return new Map(
      [...found].map(([wanted, { market_id, name, category }]) => [
        wanted,
        { market_id, name, category },
      ]),
    );
  }

  /**
   * Up to 3 live markets similar to each name, best first (HAN-297); a name
   * with none is absent. One query, none for no names; nothing is written.
   */
  async findSimilar(
    householdId: string,
    names: string[],
    em: EntityManager = this.em,
  ): Promise<Map<string, SimilarMarket[]>> {
    if (names.length === 0) return new Map();
    return rankSimilar(names, await listNamedMarkets(em, householdId));
  }

  /** Holds the household's names until `em`'s transaction ends: what `findByNames` finds in it stays true. */
  lockNames(em: EntityManager, householdId: string): Promise<void> {
    return lockMarketNames(em, householdId);
  }

  /** Records the bank's names for these markets; needs `lockNames` and live markets. */
  linkNames(
    em: EntityManager,
    householdId: string,
    links: NameLink[],
  ): Promise<void> {
    return recordNames(em, {
      householdId,
      links,
      source: MarketNameSource.BANK,
    });
  }

  /**
   * Remembers the category for the market's future bank expenses, in the
   * caller's transaction; false when nothing was written
   * (`writeMarketCategory` says when).
   */
  rememberCategory(
    em: EntityManager,
    write: MarketCategoryWrite,
  ): Promise<boolean> {
    return writeMarketCategory(em, write);
  }

  private async lookup(
    em: EntityManager,
    householdId: string,
    name: string,
  ): Promise<FoundMarket | undefined> {
    return (await lookupMarkets(em, householdId, [name])).get(name);
  }

  /** Inserts a market for a name; returns its id. */
  private async insert(
    em: EntityManager,
    householdId: string,
    dto: { name: string; city?: string; country?: string; address?: string },
  ): Promise<string> {
    const { display } = toStoredName(dto.name);
    // The previous version takes no lock during a deploy: its concurrent
    // insert of the same name is waited for and then read back below, instead
    // of the unique violation aborting the caller's transaction.
    const inserted = await execRows<{ id: string }>(
      em,
      `INSERT INTO markets (name, city, country, address, household_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (household_id, lower(name)) WHERE deleted_at IS NULL
       DO NOTHING
       RETURNING id`,
      [
        display,
        dto.city ?? null,
        dto.country ?? null,
        dto.address ?? null,
        householdId,
      ],
    );
    const [row] = inserted.length
      ? inserted
      : await execRows<{ id: string }>(
          em,
          `SELECT id FROM markets
           WHERE  household_id = ? AND lower(name) = lower(?)
             AND  deleted_at IS NULL`,
          [householdId, display],
        );
    if (!row) {
      // The insert hit the unique index, so the select must see that row.
      throw new Error(`Market "${display}" neither inserted nor found`);
    }
    return row.id;
  }

  /** With the category each market remembers, most used first. */
  async listMarkets(householdId: string): Promise<MarketListItemDto[]> {
    const markets = await this.marketRepository.find({
      household: { id: householdId },
      deleted_at: null,
    });

    if (markets.length === 0) return [];

    const conn = this.em.getConnection();
    const counts = (await conn.execute(
      `SELECT market_id, COUNT(*) AS cnt FROM bills WHERE market_id = ANY(?::uuid[]) AND status = 'confirmed' AND deleted_at IS NULL GROUP BY market_id`,
      [uuids(markets.map((m) => m.id))],
    )) as { market_id: string; cnt: string }[];
    const countMap = new Map<string, number>(
      counts.map((r) => [r.market_id, Number(r.cnt)]),
    );
    const categories = await marketCategories(this.em, householdId);

    return markets
      .map((m): MarketListItemDto => {
        const category = categories.get(m.id);
        return {
          ...this.toDto(m),
          bill_count: countMap.get(m.id) ?? 0,
          category: category ? { ...category, confidence: null } : null,
        };
      })
      .sort(
        (a, b) =>
          b.bill_count - a.bill_count ||
          b.created_at.getTime() - a.created_at.getTime(),
      );
  }

  async getMarket(id: string, householdId: string): Promise<MarketResponseDto> {
    const market = await this.marketRepository.findOne({
      id,
      household: { id: householdId },
      deleted_at: null,
    });
    if (!market) throw new NotFoundException(`Market with ID ${id} not found`);
    return this.toDto(market);
  }

  /** After a rename the previous name still leads to the market. */
  async updateMarket(
    id: string,
    householdId: string,
    dto: UpdateMarketDto,
  ): Promise<MarketResponseDto> {
    return this.em.transactional(async (em) => {
      await lockMarketNames(em, householdId);
      const market = await this.findLive(em, id, householdId);
      const previous = market.name;
      if (dto.name !== undefined) {
        await this.assertNameFree(em, householdId, dto.name, id);
        market.name = dto.name;
      }
      if (dto.city !== undefined) market.city = dto.city;
      if (dto.country !== undefined) market.country = dto.country;
      if (dto.address !== undefined) market.address = dto.address;
      await em.persist(market).flush();
      if (dto.name !== undefined) {
        for (const name of [previous, dto.name]) {
          await recordName(em, {
            householdId,
            marketId: id,
            name,
            source: MarketNameSource.MANUAL,
          });
        }
      }
      return this.toDto(market);
    });
  }

  /** Its names go with it, free for another market. */
  async softDeleteMarket(id: string, householdId: string): Promise<void> {
    await this.em.transactional(async (em) => {
      await lockMarketNames(em, householdId);
      const market = await this.findLive(em, id, householdId);
      market.deleted_at = new Date();
      await em.persist(market).flush();
      await em.nativeDelete(MarketName, { market: id });
    });
  }

  private async findLive(
    em: EntityManager,
    id: string,
    householdId: string,
  ): Promise<Market> {
    const market = await em.findOne(Market, {
      id,
      household: { id: householdId },
      deleted_at: null,
    });
    if (!market) throw new NotFoundException(`Market with ID ${id} not found`);
    return market;
  }

  /**
   * 409 when another live market of the household has this name, ignoring
   * case. A concurrent write still hits the unique index (also a 409).
   */
  private async assertNameFree(
    em: EntityManager,
    householdId: string,
    name: string,
    exceptId?: string,
  ): Promise<void> {
    const existing = await em.findOne(Market, {
      household: { id: householdId },
      [sql.lower('name')]: name.toLowerCase(),
      deleted_at: null,
    });
    if (existing && existing.id !== exceptId) {
      throw new ConflictException(
        `Market with name "${name}" already exists in this household`,
      );
    }
  }

  private toDto(market: Market): MarketResponseDto {
    return {
      id: market.id,
      name: market.name,
      address: market.address,
      city: market.city,
      country: market.country,
      created_at: market.created_at,
      bill_count: 0,
    };
  }
}
