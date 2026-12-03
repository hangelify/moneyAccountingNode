# HAN-163 copied_from Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A household copy made when an owner deletes a shared household remembers its source; every household response exposes it as `copied_from`.

**Architecture:** New nullable self-FK `households.copied_from_id` (on delete set null). `copyHouseholdForMember` writes it; `HouseholdResponseDto` gains `copied_from: string | null`, filled by the raw list SQL and by `toDto`.

**Tech Stack:** NestJS, MikroORM 7 (legacy decorators), PostgreSQL, Jest (int-spec against Postgres, e2e via supertest).

**Spec:** `docs/superpowers/specs/2026-12-03-han-163-household-copied-from-design.md`

## Global Constraints

- Field name in API: `copied_from`, type `string | null` (uuid), only the source id — no name, no date.
- Column `copied_from_id uuid null`, FK name `households_copied_from_id_fkey`, `on delete set null`, no index.
- Migration uses `set local lock_timeout = '5s'` and `set local statement_timeout = '60s'` in both `up` and `down`, like `Migration20261116100000_AddHouseholdMemberDisplayName.ts`.
- Ownership transfer (one other member) never sets the field. No backfill.
- `COPIED_COLUMNS` in `household-copy.ts` stays unchanged.
- Node 24; `npm run verify` and `npm run test:e2e` green.

## Review Focus

- A copy of a copy: `copied_from` is the nearest source (the deleted copy), not the original — pinned in Task 1 (`points a copy of a copy at the nearest source`).
- Hard-deleting the source row (int-test cleanups) must not fail and must null the link — pinned in Task 1 (`nulls copied_from_id when the source row is removed`).
- The raw list SQL must return `null`, not omit the key, for plain households — pinned in Task 2 (`toHaveProperty('copied_from', null)` on a fresh household).
- Transfer keeps the same household id with `copied_from: null` — pinned in Task 2.
- `GET /households/:hid` (detail, built by `toDto`) agrees with the list — pinned in Task 2.

---

### Task 1: Column, entity, copy writes the link

**Files:**
- Create: `src/migrations/Migration20261203100000_AddHouseholdCopiedFrom.ts`
- Modify: `src/entities/household.entity.ts`
- Modify: `src/modules/household/household-copy.ts:327-332` (insert into households)
- Test: `src/modules/household/household-copy.int-spec.ts`

**Interfaces:**
- Produces: column `households.copied_from_id`; entity property `Household.copied_from?: Rel<Household> | null` (`ManyToOne(() => Household, { nullable: true, fieldName: 'copied_from_id', foreignKeyName: 'households_copied_from_id_fkey', deleteRule: 'set null', updateRule: 'no action' })`).

- [ ] **Step 1: Write the failing tests** in `household-copy.int-spec.ts`, reusing the file's `seedRichHousehold`, `copy`, `one`, `sql` helpers:
  - extend `copies every row 1:1 with new ids`: select also `copied_from_id`; expect `{ name: 'Mine', currency: 'EUR', created_by: s.b, copied_from_id: s.h }`;
  - `it('points a copy of a copy at the nearest source')`: `first = await copy(s.h, s.b, 'A')`; `second = await copy(first, s.b, 'B')`; expect `copied_from_id` of `second` toBe `first`;
  - `it('nulls copied_from_id when the source row is removed')`: copy an empty household (no categories, bills), then hard-delete the *source* row (`delete from household_members where household_id = ?`, then `delete from households where id = ?`); expect no error and the copy's `copied_from_id` toBeNull.
- [ ] **Step 2: Run** `npx jest src/modules/household/household-copy.int-spec.ts` — expect FAIL (`column "copied_from_id" does not exist`).
- [ ] **Step 3: Write the migration** (`up`: `alter table "households" add column "copied_from_id" uuid null;` then `alter table "households" add constraint "households_copied_from_id_fkey" foreign key ("copied_from_id") references "households" ("id") on update no action on delete set null;`; `down`: drop constraint, drop column), with a header comment why (HAN-163, soft-delete keeps the FK valid, set null for hard deletes in tests, no index — never filtered). Add the entity property above.
- [ ] **Step 4: Write the link in `copyHouseholdForMember`**: add `copied_from_id` to the insert column list with `source.id` as the value.
- [ ] **Step 5: Run** `npm run migration:up`, `npm run migration:drift`, `npm run migrations:lint`, then the int spec — expect all PASS (including `COPIED_COLUMNS matches the schema`).
- [ ] **Step 6: Commit** `feat(household): household copies remember their source (HAN-163)`.

### Task 2: `copied_from` in household responses

**Files:**
- Modify: `src/modules/household/dto/household-response.dto.ts` (`HouseholdResponseDto`)
- Modify: `src/modules/household/household.service.ts` (`listHouseholds` SQL ~line 134, `toDto` ~line 720)
- Test: `test/household-shared-delete.e2e-spec.ts`, `test/household-lifecycle.e2e-spec.ts`
- Check: `src/modules/household/household.service.spec.ts` — update object-equality expectations that now miss `copied_from`.

**Interfaces:**
- Consumes: `Household.copied_from` from Task 1.
- Produces: `HouseholdResponseDto.copied_from: string | null` with `@ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'The household this one was copied from when its owner deleted a shared household; null otherwise' })`. Inherited by `HouseholdListItemDto` and `HouseholdDetailResponseDto`.

- [ ] **Step 1: Write the failing e2e assertions**
  - `household-shared-delete.e2e-spec.ts` › `gives each member a copy`: in the per-member loop add `copied_from: s.hid` to the `toMatchObject` of `listed`, and `GET /households/${hid}` as that user → `expect(body.copied_from).toBe(s.hid)`.
  - › `transfers to the only other member`: after delete, the member's `households(member)` entry with `id === hid` → `toHaveProperty('copied_from', null)`.
  - `household-lifecycle.e2e-spec.ts`: on a freshly created household, the `POST /households` response and its `GET /households` entry → `toHaveProperty('copied_from', null)`.
- [ ] **Step 2: Run** `npm run test:e2e -- household-shared-delete household-lifecycle` — expect FAIL (`copied_from` missing).
- [ ] **Step 3: Implement**: DTO field as above; `listHouseholds` adds `h.copied_from_id as copied_from`; `toDto` sets `copied_from: h.copied_from?.id ?? null` (reference id, no populate).
- [ ] **Step 4: Run** the same e2e command and `npx jest src/modules/household` — expect PASS; fix `household.service.spec.ts` expectations if they compare whole DTOs.
- [ ] **Step 5: Commit** `feat(household): copied_from in household responses (HAN-163)`.

### Task 3: Full verification

- [ ] **Step 1:** `npm run verify` — expect all green (type-check, lint, arch, dup, knip, tests).
- [ ] **Step 2:** `npm run test:e2e` — expect 0 failed.
- [ ] **Step 3:** Open Swagger JSON (or the e2e Swagger snapshot, if any) and confirm `copied_from` is `nullable`, `format: uuid` on `HouseholdResponseDto`.
