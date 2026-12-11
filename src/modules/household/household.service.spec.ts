import {
  BadRequestException,
  ForbiddenException,
  ConflictException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { EntityRepository, EntityManager } from '@mikro-orm/core';
import { HouseholdService } from './household.service';
import type { CategoryDefaultsService } from '../category';
import { HouseholdMember } from '../../entities/household-member.entity';
import { Currency } from '../../types/currency.enum';

process.env['FRONTEND_URL'] = 'https://app.example.com';

function makeService() {
  const memberRepo = {
    findOne: jest.fn(),
    find: jest.fn(),
  } as unknown as EntityRepository<HouseholdMember>;
  const em = {
    persist: jest.fn().mockReturnThis(),
    flush: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn().mockReturnValue({}),
    find: jest.fn(),
    findOne: jest.fn(),
    findOneOrFail: jest.fn(),
    nativeDelete: jest.fn().mockResolvedValue(1),
    count: jest.fn().mockResolvedValue(0),
    getTransactionContext: jest.fn(),
    getConnection: jest
      .fn()
      .mockReturnValue({ execute: jest.fn().mockResolvedValue([]) }),
    transactional: jest
      .fn()
      .mockImplementation((fn: (em: EntityManager) => Promise<unknown>) =>
        fn(em),
      ),
  } as unknown as EntityManager;
  const categoryDefaults = {
    seedForHousehold: jest.fn().mockResolvedValue({
      groupsCreated: 0,
      categoriesCreated: 0,
      subCategoriesCreated: 0,
    }),
  } as unknown as CategoryDefaultsService;
  (em.findOneOrFail as jest.Mock).mockResolvedValue({
    currency: Currency.MDL,
  });
  return {
    service: new HouseholdService(
      memberRepo,
      em,
      { maxActiveInvites: 20, maxHouseholds: 5 },
      categoryDefaults,
    ),
    categoryDefaults,
    memberRepo,
    em,
  };
}

const userId = 'user-1';
const hid = 'hh-1';

describe('HouseholdService', () => {
  describe('createHousehold', () => {
    it('creates household + owner membership and returns DTO', async () => {
      const { service, em, categoryDefaults } = makeService();
      const result = await service.createHousehold(userId, { name: 'Family' });
      expect(em.flush as jest.Mock).toHaveBeenCalled();
      // Seeded in the creating transaction, so a failed seed rolls it back.
      expect(categoryDefaults.seedForHousehold).toHaveBeenCalledWith(
        undefined,
        em,
      );
      expect(result.name).toBe('Family');
      expect(result.member_count).toBe(1);
      expect(result.role).toBe('owner');
    });

    it("without currency uses the creator's currency", async () => {
      const { service } = makeService();
      const result = await service.createHousehold(userId, { name: 'Family' });
      expect(result.currency).toBe(Currency.MDL);
    });

    it('with currency USD keeps USD', async () => {
      const { service } = makeService();
      const result = await service.createHousehold(userId, {
        name: 'Family',
        currency: Currency.USD,
      });
      expect(result.currency).toBe(Currency.USD);
    });
  });

  describe('assertOwner', () => {
    it('does nothing when role is owner', () => {
      const { service } = makeService();
      expect(() => {
        service.assertOwner({ householdId: hid, role: 'owner' });
      }).not.toThrow();
    });

    it('throws ForbiddenException when role is member', () => {
      const { service } = makeService();
      expect(() => {
        service.assertOwner({ householdId: hid, role: 'member' });
      }).toThrow(ForbiddenException);
    });
  });

  describe('updateHousehold', () => {
    it('updates the name and returns DTO', async () => {
      const { service, memberRepo, em } = makeService();
      const household = {
        id: hid,
        name: 'Old',
        created_at: new Date(),
        deleted_at: null,
      };
      (em.findOne as jest.Mock).mockResolvedValue(household);
      (memberRepo.find as jest.Mock).mockResolvedValue([
        { user: { id: userId }, role: 'member', display_name: null },
      ]);

      const result = await service.updateHousehold(hid, userId, {
        name: 'New',
      });

      expect(household.name).toBe('New');
      expect(em.flush as jest.Mock).toHaveBeenCalled();
      expect(result.name).toBe('New');
      expect(result.role).toBe('member');
    });

    it('changes only currency when name is absent', async () => {
      const { service, memberRepo, em } = makeService();
      const household = {
        id: hid,
        name: 'Old',
        currency: Currency.EUR,
        created_at: new Date(),
        deleted_at: null,
      };
      (em.findOne as jest.Mock).mockResolvedValue(household);
      (memberRepo.find as jest.Mock).mockResolvedValue([
        { user: { id: userId }, role: 'member', display_name: null },
      ]);

      const result = await service.updateHousehold(hid, userId, {
        currency: Currency.USD,
      });

      expect(household.name).toBe('Old');
      expect(result.name).toBe('Old');
      expect(result.currency).toBe(Currency.USD);
    });

    it("refuses when the caller's membership is gone", async () => {
      const { service, memberRepo, em } = makeService();
      (em.findOne as jest.Mock).mockResolvedValue({
        id: hid,
        name: 'X',
        created_at: new Date(),
        deleted_at: null,
      });
      (memberRepo.find as jest.Mock).mockResolvedValue([
        { user: { id: 'someone-else' }, role: 'owner', display_name: null },
      ]);
      await expect(
        service.updateHousehold(hid, userId, { name: 'Y' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects an empty update', async () => {
      const { service } = makeService();
      await expect(
        service.updateHousehold(hid, userId, {}),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws NotFoundException when household not found', async () => {
      const { service, em } = makeService();
      (em.findOne as jest.Mock).mockResolvedValue(null);
      await expect(
        service.updateHousehold(hid, userId, { name: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('removeMember', () => {
    it('throws ConflictException when sole owner tries to remove themselves', async () => {
      const { service, em } = makeService();
      // The locked membership rows: the requester is the owner.
      (em.getConnection as jest.Mock).mockReturnValue({
        execute: jest.fn((query: string) => {
          if (query.includes('"household_members"')) {
            return Promise.resolve([{ user_id: userId, role: 'owner' }]);
          }
          // The household is live.
          return Promise.resolve(query.includes('"households"') ? [{}] : []);
        }),
      });
      (em.find as jest.Mock).mockResolvedValue([
        { role: 'owner', user: { id: userId } },
      ]);

      await expect(
        service.removeMember(hid, userId, userId),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });
});

describe('HouseholdService.softDeleteHousehold retry', () => {
  const deadlock = Object.assign(new Error('deadlock detected'), {
    code: '40P01',
  });
  const done = { outcome: 'deleted', transferred_to: null, copies: [] };

  function withAttempts(...results: (Error | typeof done)[]): {
    service: HouseholdService;
    attempt: jest.Mock;
    warn: jest.SpyInstance;
  } {
    const { service } = makeService();
    const attempt = jest.fn();
    for (const r of results) {
      if (r instanceof Error) attempt.mockRejectedValueOnce(r);
      else attempt.mockResolvedValueOnce(r);
    }
    (service as unknown as { deleteOnce: jest.Mock }).deleteOnce = attempt;
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    return { service, attempt, warn };
  }

  afterEach(() => jest.restoreAllMocks());

  it('retries two deadlocks and succeeds on the third attempt', async () => {
    const { service, attempt, warn } = withAttempts(deadlock, deadlock, done);
    await expect(service.softDeleteHousehold(hid, userId)).resolves.toBe(done);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(
      expect.stringContaining(`household ${hid} deadlocked (attempt 2 of 3)`),
    );
  });

  it('rethrows the third deadlock', async () => {
    const { service, attempt } = withAttempts(deadlock, deadlock, deadlock);
    await expect(service.softDeleteHousehold(hid, userId)).rejects.toBe(
      deadlock,
    );
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('rethrows any other error without a retry', async () => {
    const other = new ConflictException('last_household');
    const { service, attempt, warn } = withAttempts(other, done);
    await expect(service.softDeleteHousehold(hid, userId)).rejects.toBe(other);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('HouseholdService email verification gate', () => {
  it('refuses to create an invite for an unverified inviter', async () => {
    const { service, em } = makeService();

    await expect(
      service.createInvite(
        hid,
        { id: userId, email_verified_at: null },
        { email: 'jane@example.com' },
      ),
    ).rejects.toThrow(new ForbiddenException('Email address is not verified'));
    expect(em.transactional as jest.Mock).not.toHaveBeenCalled();
  });

  it('refuses to accept an invite for an unverified user', async () => {
    const { service, em } = makeService();

    await expect(
      service.acceptInvite('a'.repeat(64), {
        id: userId,
        email: 'jane@example.com',
        email_verified_at: null,
      }),
    ).rejects.toThrow(new ForbiddenException('Email address is not verified'));
    expect(em.transactional as jest.Mock).not.toHaveBeenCalled();
  });
});
