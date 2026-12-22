import {
  Inject,
  Injectable,
  ForbiddenException,
  NotFoundException,
  ConflictException,
  GoneException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@mikro-orm/nestjs';
import {
  DeadlockException,
  EntityRepository,
  EntityManager,
  LockMode,
} from '@mikro-orm/core';
import { createHash, randomBytes } from 'crypto';
import { Household } from '../../entities/household.entity';
import { HouseholdRevision } from '../../entities/household-revision.entity';
import { HouseholdMember } from '../../entities/household-member.entity';
import { HouseholdInvite } from '../../entities/household-invite.entity';
import { User } from '../../entities/user.entity';
import type { Currency } from '../../types/currency.enum';
import type { HouseholdContext } from './guards/household-member.guard';
import { CreateHouseholdDto } from './dto/create-household.dto';
import { UpdateHouseholdDto } from './dto/update-household.dto';
import { UpdateMyHouseholdDto } from './dto/update-my-household.dto';
import { CreateInviteDto } from './dto/create-invite.dto';
import {
  HouseholdResponseDto,
  HouseholdDetailResponseDto,
  HouseholdRevisionDto,
  HouseholdListItemDto,
  HouseholdMemberDto,
  InviteListItemDto,
  InviteResponseDto,
} from './dto/household-response.dto';
import { normalizeEmail } from '../../common/transforms/normalize-email';
import { HOUSEHOLD_LIMITS, type HouseholdLimits } from './household-limits.env';
import { countLiveMemberships, lockUserHouseholds } from './household-locks';
import {
  DeleteHouseholdResponseDto,
  HouseholdCopyDto,
} from './dto/delete-household-response.dto';
import { buildCopyMaps, copyHouseholdForMember } from './household-copy';
import { CategoryDefaultsService } from '../category';

/** Attempts of a household delete that Postgres picked as a deadlock victim. */
const DELETE_ATTEMPTS = 3;

/** ORM calls throw DeadlockException; raw `execute` throws the pg error. */
function isDeadlock(err: unknown): boolean {
  return (
    err instanceof DeadlockException ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === '40P01')
  );
}

@Injectable()
export class HouseholdService {
  private readonly logger = new Logger(HouseholdService.name);
  private readonly frontendUrl: string;

  constructor(
    @InjectRepository(HouseholdMember)
    private readonly memberRepo: EntityRepository<HouseholdMember>,
    private readonly em: EntityManager,
    @Inject(HOUSEHOLD_LIMITS) private readonly limits: HouseholdLimits,
    private readonly categoryDefaults: CategoryDefaultsService,
  ) {
    const url = process.env['FRONTEND_URL'];
    if (!url)
      throw new Error('Required environment variable FRONTEND_URL is not set');
    this.frontendUrl = url;
  }

  assertOwner(ctx: HouseholdContext): void {
    if (ctx.role !== 'owner') {
      throw new ForbiddenException(
        'Only the household owner can perform this action',
      );
    }
  }

  async createHousehold(
    userId: string,
    dto: CreateHouseholdDto,
  ): Promise<HouseholdResponseDto> {
    const household = await this.em.transactional(async (txEm) => {
      await this.assertBelowHouseholdLimit(txEm, userId);
      return this.insertHousehold(txEm, userId, dto.name, dto.currency);
    });

    return this.toDto(household, 1, 'owner');
  }

  /**
   * Inserts a household owned by `userId` (currency: the given one, else
   * the user's) with its default categories, in `txEm`'s transaction: a
   * household is never left without its categories.
   */
  private async insertHousehold(
    txEm: EntityManager,
    userId: string,
    name: string,
    currency?: Currency,
  ): Promise<Household> {
    const created = new Household();
    created.name = name;
    created.created_by = txEm.getReference(User, userId);
    created.currency =
      currency ?? (await txEm.findOneOrFail(User, userId)).currency;

    const member = new HouseholdMember();
    member.household = created;
    member.user = txEm.getReference(User, userId);
    member.role = 'owner';

    txEm.persist(created);
    txEm.persist(member);
    await txEm.flush();
    await this.categoryDefaults.seedForHousehold(created.id, txEm);
    return created;
  }

  /**
   * The user's live households, oldest first, in one query. bill_count
   * counts confirmed and draft bills, so a client can warn before deleting.
   */
  async listHouseholds(userId: string): Promise<HouseholdListItemDto[]> {
    const rows = (await this.em.getConnection().execute(
      `select h.id,
              coalesce(m.display_name, h.name) as name,
              h.name as original_name,
              h.currency,
              m.role,
              h.created_at,
              h.copied_from_id as copied_from,
              (select count(*) from household_members m2
                where m2.household_id = h.id)::int as member_count,
              (select count(*) from bills b
                where b.household_id = h.id
                  and b.deleted_at is null
                  and b.status in ('confirmed', 'draft'))::int as bill_count
         from household_members m
         join households h on h.id = m.household_id
        where m.user_id = ? and h.deleted_at is null
        order by h.created_at asc, h.id asc`,
      [userId],
    )) as (Omit<HouseholdListItemDto, 'created_at'> & {
      created_at: string | Date;
    })[];
    // A raw query returns timestamptz as Postgres text; every other
    // household response serializes a Date (ISO 8601).
    return rows.map((r) => ({ ...r, created_at: new Date(r.created_at) }));
  }

  async getHousehold(
    hid: string,
    userId: string,
  ): Promise<HouseholdDetailResponseDto> {
    const household = await this.em.findOne(
      Household,
      { id: hid, deleted_at: null },
      { populate: ['members.user'] },
    );
    if (!household) throw new NotFoundException(`Household ${hid} not found`);

    const members: HouseholdMemberDto[] = household.members
      .getItems()
      .map((m) => ({
        user_id: m.user.id,
        email: m.user.email,
        first_name: m.user.first_name,
        last_name: m.user.last_name,
        role: m.role,
        joined_at: m.joined_at,
      }));

    const mine = household.members.getItems().find((m) => m.user.id === userId);
    if (!mine) throw new ForbiddenException();
    return {
      ...this.toDto(household, members.length, mine.role, mine.display_name),
      members,
      revision: (await this.getRevision(hid)).revision,
    };
  }

  /**
   * The budget revision of the household (HAN-269): 0 until its first
   * change. The member guard has already refused a deleted household.
   */
  async getRevision(hid: string): Promise<HouseholdRevisionDto> {
    const row = await this.em.findOne(HouseholdRevision, { household: hid });
    return { revision: row?.revision ?? 0 };
  }

  async updateHousehold(
    hid: string,
    userId: string,
    dto: UpdateHouseholdDto,
  ): Promise<HouseholdResponseDto> {
    if (dto.name === undefined && dto.currency === undefined) {
      throw new BadRequestException('Nothing to update');
    }
    const household = await this.em.findOne(Household, {
      id: hid,
      deleted_at: null,
    });
    if (!household) throw new NotFoundException(`Household ${hid} not found`);
    if (dto.name !== undefined) household.name = dto.name;
    if (dto.currency !== undefined) household.currency = dto.currency;
    await this.em.persist(household).flush();
    return this.toResponse(household, userId);
  }

  /** Sets (or, with null, clears) the caller's own name for the household. */
  async updateMyHousehold(
    hid: string,
    userId: string,
    dto: UpdateMyHouseholdDto,
  ): Promise<HouseholdResponseDto> {
    const household = await this.em.findOne(Household, {
      id: hid,
      deleted_at: null,
    });
    if (!household) throw new NotFoundException(`Household ${hid} not found`);
    // Through the entity, not nativeUpdate: the guard has already loaded
    // this membership, and the response is built from that loaded copy.
    const mine = await this.memberRepo.findOneOrFail({
      household: { id: hid },
      user: { id: userId },
    });
    mine.display_name = dto.display_name;
    await this.em.flush();
    return this.toResponse(household, userId);
  }

  private async toResponse(
    household: Household,
    userId: string,
  ): Promise<HouseholdResponseDto> {
    const members = await this.memberRepo.find({
      household: { id: household.id },
    });
    const mine = members.find((m) => m.user.id === userId);
    // The guard checked membership; it can be gone by now (removed
    // concurrently). Refuse rather than guess the role.
    if (!mine) throw new ForbiddenException();
    return this.toDto(household, members.length, mine.role, mine.display_name);
  }

  /**
   * Deletes a household of `ownerId`. Solo: soft-deletes it. One other
   * member: hands it over. More: soft-deletes it after copying it for each
   * other member. Refused when it is the owner's last live household.
   * A writer locking several bills out of id order can deadlock with the
   * copy snapshot; Postgres aborts one side, and the delete is retried.
   */
  async softDeleteHousehold(
    hid: string,
    ownerId: string,
  ): Promise<DeleteHouseholdResponseDto> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.deleteOnce(hid, ownerId);
      } catch (err) {
        if (attempt >= DELETE_ATTEMPTS || !isDeadlock(err)) throw err;
        this.logger.warn(
          `Deleting household ${hid} deadlocked (attempt ${String(attempt)} of ${String(DELETE_ATTEMPTS)}), retrying`,
        );
      }
    }
  }

  private deleteOnce(
    hid: string,
    ownerId: string,
  ): Promise<DeleteHouseholdResponseDto> {
    return this.em.transactional(async (txEm) => {
      await lockUserHouseholds(txEm, ownerId);
      const locked = await this.lockForDelete(txEm, hid);

      if ((await countLiveMemberships(txEm, ownerId)) <= 1) {
        throw new ConflictException({
          message: 'The last household cannot be deleted',
          reason: 'last_household',
        });
      }
      const others = locked.members.filter((m) => m.user_id !== ownerId);
      const [only] = others;
      if (only && others.length === 1) {
        await this.transferHousehold(txEm, hid, ownerId, only.user_id);
        return {
          outcome: 'transferred',
          transferred_to: only.user_id,
          copies: [],
        };
      }
      if (others.length > 0) {
        const copies = await this.copyForMembers(txEm, locked, others);
        await this.softDeleteRow(txEm, hid);
        return { outcome: 'copied', transferred_to: null, copies };
      }
      await this.softDeleteRow(txEm, hid);
      return { outcome: 'deleted', transferred_to: null, copies: [] };
    });
  }

  /**
   * Hands the household to its only other member: they become owner, the old
   * owner's membership goes, and every pending invite is revoked (an invite
   * issued by the old owner must not outlive their access).
   */
  private async transferHousehold(
    txEm: EntityManager,
    hid: string,
    ownerId: string,
    newOwnerId: string,
  ): Promise<void> {
    const conn = txEm.getConnection();
    const ctx: unknown = txEm.getTransactionContext();
    await conn.execute(
      `update "household_members" set "role" = 'owner' where "household_id" = ? and "user_id" = ?`,
      [hid, newOwnerId],
      'run',
      ctx,
    );
    await conn.execute(
      'delete from "household_members" where "household_id" = ? and "user_id" = ?',
      [hid, ownerId],
      'run',
      ctx,
    );
    await conn.execute(
      `update "household_invites" set "status" = 'revoked' where "household_id" = ? and "status" = 'pending'`,
      [hid],
      'run',
      ctx,
    );
  }

  /**
   * Gives every member in `members` (ascending user_id) their own copy of the
   * household. Bills, category groups and categories are locked FOR SHARE
   * first, so edits of existing rows (and of their limits) either finished
   * before or wait for the whole copy; the rows to copy are then picked once,
   * so every copy holds the same rows. Groups go before categories, as when a
   * group is deleted or given categories.
   */
  private async copyForMembers(
    txEm: EntityManager,
    source: { id: string; name: string; currency: Currency },
    members: { user_id: string; display_name: string | null }[],
  ): Promise<HouseholdCopyDto[]> {
    const conn = txEm.getConnection();
    const ctx: unknown = txEm.getTransactionContext();
    await conn.execute(
      'select 1 from "bills" where "household_id" = ? and "deleted_at" is null order by "id" for share',
      [source.id],
      'all',
      ctx,
    );
    await conn.execute(
      'select 1 from "category_groups" where "household_id" = ? order by "id" for share',
      [source.id],
      'all',
      ctx,
    );
    await conn.execute(
      'select 1 from "categories" where "household_id" = ? order by "id" for share',
      [source.id],
      'all',
      ctx,
    );
    const maps = await buildCopyMaps(txEm, source);
    const copies: HouseholdCopyDto[] = [];
    for (const member of members) {
      const householdId = await copyHouseholdForMember(txEm, maps, member);
      copies.push({ user_id: member.user_id, household_id: householdId });
    }
    return copies;
  }

  private async softDeleteRow(txEm: EntityManager, hid: string): Promise<void> {
    await txEm
      .getConnection()
      .execute(
        'update "households" set "deleted_at" = now() where "id" = ?',
        [hid],
        'run',
        txEm.getTransactionContext(),
      );
  }

  /**
   * Locks, in a fixed order, everything a delete decides on: pending invites
   * (an accept would add a member), the household row (FOR NO KEY UPDATE, so
   * bill inserts taking FOR KEY SHARE are not blocked) and its members.
   * Call after `lockUserHouseholds`.
   */
  private async lockForDelete(
    txEm: EntityManager,
    hid: string,
  ): Promise<{
    id: string;
    name: string;
    currency: Currency;
    members: {
      user_id: string;
      role: 'owner' | 'member';
      display_name: string | null;
    }[];
  }> {
    const conn = txEm.getConnection();
    const ctx: unknown = txEm.getTransactionContext();
    await conn.execute(
      `select "id" from "household_invites" where "household_id" = ? and "status" = 'pending' order by "id" for update`,
      [hid],
      'all',
      ctx,
    );
    const rows = (await conn.execute(
      'select "id", "name", "currency" from "households" where "id" = ? and "deleted_at" is null for no key update',
      [hid],
      'all',
      ctx,
    )) as { id: string; name: string; currency: Currency }[];
    const household = rows[0];
    if (!household) throw new NotFoundException(`Household ${hid} not found`);
    const members = (await conn.execute(
      'select "user_id", "role", "display_name" from "household_members" where "household_id" = ? order by "user_id" for update',
      [hid],
      'all',
      ctx,
    )) as {
      user_id: string;
      role: 'owner' | 'member';
      display_name: string | null;
    }[];
    return { ...household, members };
  }

  // Invites are bound to an email address, so both ends must have proven
  // they own theirs.
  private assertEmailVerified(user: Pick<User, 'email_verified_at'>): void {
    if (!user.email_verified_at) {
      throw new ForbiddenException('Email address is not verified');
    }
  }

  async createInvite(
    hid: string,
    inviter: Pick<User, 'id' | 'email_verified_at'>,
    dto: CreateInviteDto,
  ): Promise<InviteResponseDto> {
    this.assertEmailVerified(inviter);
    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await this.em.transactional(async (txEm) => {
      // Locking the household serializes invite creation, so concurrent
      // requests cannot overshoot the active invite limit.
      const household = await txEm.findOne(
        Household,
        { id: hid, deleted_at: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!household) throw new NotFoundException(`Household ${hid} not found`);
      // Re-checked under the lock: a transfer that committed meanwhile took
      // the inviter's ownership away.
      const owner = await txEm.findOne(HouseholdMember, {
        household: { id: hid },
        user: { id: inviter.id },
        role: 'owner',
      });
      if (!owner) {
        throw new ForbiddenException(
          'Only the household owner can perform this action',
        );
      }

      const active = await txEm.count(HouseholdInvite, {
        household: { id: hid },
        status: 'pending',
        expires_at: { $gt: new Date() },
      });
      if (active >= this.limits.maxActiveInvites) {
        throw new ConflictException(
          `A household can have at most ${this.limits.maxActiveInvites} active invites; revoke one first`,
        );
      }

      const invite = new HouseholdInvite();
      invite.household = household;
      invite.invited_by = txEm.getReference(User, inviter.id);
      invite.invitee_email = normalizeEmail(dto.email);
      invite.token_hash = tokenHash;
      invite.expires_at = expiresAt;
      txEm.persist(invite);
    });

    return {
      token: rawToken,
      invite_url: `${this.frontendUrl}/invite/${rawToken}`,
      expires_at: expiresAt,
    };
  }

  async listInvites(hid: string): Promise<InviteListItemDto[]> {
    const invites = await this.em.find(
      HouseholdInvite,
      { household: { id: hid } },
      { orderBy: { created_at: 'desc', id: 'desc' } },
    );
    const now = new Date();
    return invites.map((i) => ({
      id: i.id,
      invitee_email: i.invitee_email,
      status:
        i.status === 'pending' && i.expires_at <= now ? 'expired' : i.status,
      expires_at: i.expires_at,
      created_at: i.created_at,
    }));
  }

  /** Revokes a pending invite. Revoking a revoked invite is a no-op. */
  async revokeInvite(hid: string, inviteId: string): Promise<void> {
    // A concurrent accept holds the row lock; this update waits for it and
    // then no longer matches, so an accepted invite is never revoked.
    const revoked = await this.em.nativeUpdate(
      HouseholdInvite,
      { id: inviteId, household: { id: hid }, status: 'pending' },
      { status: 'revoked' },
    );
    if (revoked > 0) return;

    const invite = await this.em.findOne(HouseholdInvite, {
      id: inviteId,
      household: { id: hid },
    });
    if (!invite) throw new NotFoundException(`Invite ${inviteId} not found`);
    if (invite.status === 'accepted') {
      throw new ConflictException('An accepted invite cannot be revoked');
    }
  }

  async acceptInvite(
    rawToken: string,
    user: Pick<User, 'id' | 'email' | 'email_verified_at'>,
  ): Promise<void> {
    this.assertEmailVerified(user);
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');

    await this.em.transactional(async (txEm) => {
      const lockedInvite = await txEm.findOne(
        HouseholdInvite,
        { token_hash: tokenHash },
        // Locks the invite row only: populating the household here would join
        // it into the FOR UPDATE and block every write into that household.
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!lockedInvite) throw new GoneException({ reason: 'not_found' });
      // Checked first: a holder of someone else's link learns nothing more.
      if (lockedInvite.invitee_email !== normalizeEmail(user.email)) {
        throw new ForbiddenException(
          'This invite was issued to a different email address',
        );
      }
      await txEm.populate(lockedInvite, ['household']);
      if (lockedInvite.household.deleted_at)
        throw new GoneException({ reason: 'household_deleted' });
      if (lockedInvite.status === 'revoked')
        throw new GoneException({ reason: 'revoked' });

      const existing = await txEm.findOne(HouseholdMember, {
        household: { id: lockedInvite.household.id },
        user: { id: user.id },
      });
      if (existing) throw this.alreadyMember();

      if (lockedInvite.status === 'accepted')
        throw new GoneException({ reason: 'already_accepted' });
      if (lockedInvite.expires_at <= new Date())
        throw new GoneException({ reason: 'expired' });

      await this.assertBelowHouseholdLimit(txEm, user.id);

      // FOR SHARE: a concurrent delete (FOR NO KEY UPDATE) either waits for this
      // join and then sees the new member, or wins and this join is refused.
      // It does not conflict with the FOR KEY SHARE of bill inserts.
      const live = (await txEm
        .getConnection()
        .execute(
          'select 1 from "households" where "id" = ? and "deleted_at" is null for share',
          [lockedInvite.household.id],
          'all',
          txEm.getTransactionContext(),
        )) as unknown[];
      if (live.length === 0)
        throw new GoneException({ reason: 'household_deleted' });

      // Another invite of this user to the same household may be accepted
      // concurrently: the loser inserts nothing and leaves its invite unspent.
      const inserted = await (txEm
        .getConnection()
        .execute(
          'insert into "household_members" ("household_id", "user_id", "role") values (?, ?, ?) on conflict do nothing returning 1',
          [lockedInvite.household.id, user.id, 'member'],
          'all',
          txEm.getTransactionContext(),
        ) as Promise<unknown[]>);
      if (inserted.length === 0) throw this.alreadyMember();

      lockedInvite.status = 'accepted';
      txEm.persist(lockedInvite);
    });
  }

  /**
   * Locks the user's household count for the rest of `txEm`'s transaction
   * and refuses one more household at the limit.
   */
  private async assertBelowHouseholdLimit(
    txEm: EntityManager,
    userId: string,
  ): Promise<void> {
    await lockUserHouseholds(txEm, userId);
    const count = await countLiveMemberships(txEm, userId);
    if (count >= this.limits.maxHouseholds) {
      throw new ConflictException({
        message: `A user can belong to at most ${String(this.limits.maxHouseholds)} households`,
        reason: 'household_limit',
      });
    }
  }

  private alreadyMember(): ConflictException {
    return new ConflictException({
      message: 'You are already a member of this household',
      reason: 'already_member',
    });
  }

  async removeMember(
    hid: string,
    requesterId: string,
    targetUserId: string,
  ): Promise<void> {
    await this.em.transactional(async (txEm) => {
      // Leaving changes the target's household count: same lock as create,
      // accept and delete, so no user is left without a household.
      await lockUserHouseholds(txEm, targetUserId);
      const rows = await this.lockMemberRows(
        txEm,
        hid,
        requesterId,
        targetUserId,
      );
      const requester = rows.find((r) => r.user_id === requesterId);
      if (!requester) throw new ForbiddenException();
      if (requester.role !== 'owner' && requesterId !== targetUserId) {
        throw new ForbiddenException('Members can only remove themselves');
      }
      if (!rows.some((r) => r.user_id === targetUserId)) {
        throw new NotFoundException(
          `User ${targetUserId} is not a member of this household`,
        );
      }

      if (requester.role === 'owner' && requesterId === targetUserId) {
        const owners = await txEm.find(
          HouseholdMember,
          { household: { id: hid }, role: 'owner' },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
        );
        if (owners.length <= 1) {
          throw new ConflictException(
            'Cannot remove the last owner of a household',
          );
        }
      }

      const lastHousehold =
        (await countLiveMemberships(txEm, targetUserId)) <= 1;
      if (lastHousehold && requesterId === targetUserId) {
        throw new ConflictException({
          message: 'You cannot leave your last household',
          reason: 'last_household',
        });
      }

      await txEm.nativeDelete(HouseholdMember, {
        household: { id: hid },
        user: { id: targetUserId },
      });
      // Removed by the owner from their last household: they get a fresh
      // personal one, as at registration.
      if (lastHousehold)
        await this.insertHousehold(txEm, targetUserId, 'Personal');
    });
  }

  /**
   * Locks the two members' rows of a live household and returns them.
   * Rights are read from the locked rows, in user_id order like the delete:
   * a transfer that committed meanwhile (the leaver became the owner) is
   * seen here. A delete that committed meanwhile keeps the member rows (and
   * may have given them copies): the household is gone, not left.
   */
  private async lockMemberRows(
    txEm: EntityManager,
    hid: string,
    requesterId: string,
    targetUserId: string,
  ): Promise<{ user_id: string; role: 'owner' | 'member' }[]> {
    const conn = txEm.getConnection();
    const ctx: unknown = txEm.getTransactionContext();
    const rows = (await conn.execute(
      'select "user_id", "role" from "household_members" where "household_id" = ? and "user_id" in (?, ?) order by "user_id" for update',
      [hid, requesterId, targetUserId],
      'all',
      ctx,
    )) as { user_id: string; role: 'owner' | 'member' }[];
    const live = (await conn.execute(
      'select 1 from "households" where "id" = ? and "deleted_at" is null',
      [hid],
      'all',
      ctx,
    )) as unknown[];
    if (live.length === 0) {
      throw new NotFoundException(`Household ${hid} not found`);
    }
    return rows;
  }

  private toDto(
    h: Household,
    memberCount: number,
    role: 'owner' | 'member',
    displayName?: string | null,
  ): HouseholdResponseDto {
    return {
      id: h.id,
      name: displayName ?? h.name,
      original_name: h.name,
      currency: h.currency,
      created_at: h.created_at,
      member_count: memberCount,
      role,
      copied_from: h.copied_from?.id ?? null,
    };
  }
}
