import { normalizeMerchant } from '../../common/utils/merchant-name';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import { type BankMatch, type BatchRefs, liveTarget } from '../bill';
import type { MarketService } from '../market';
import type {
  CandidateBillDto,
  PreviewCategoryDto,
  PreviewGroupDto,
  PreviewGroupsDto,
  PreviewRowDto,
  PreviewTotalsDto,
  PreviewTypeTotalsDto,
} from './dto/bank-import-preview.dto';
import { suggestionOf } from './shop-categories';
import { fromCents, toCents } from './statement/maib-values';

/** The household's shops by the bank's text of an expense. */
export type KnownShops = Awaited<ReturnType<MarketService['findByNames']>>;

/** The live categories among those suggested for the rows. */
type SuggestedRefs = Pick<BatchRefs, 'categories' | 'subCats'>;

/** A pending import has no created or linked rows: bills come with confirming. */
const GROUP_OF: Record<BankTransactionStatus, keyof PreviewGroupsDto> = {
  [BankTransactionStatus.NEW]: 'new',
  [BankTransactionStatus.CREATED]: 'linked',
  [BankTransactionStatus.LINKED]: 'linked',
  [BankTransactionStatus.ALREADY_IMPORTED]: 'already_imported',
  [BankTransactionStatus.SKIPPED]: 'skipped',
  [BankTransactionStatus.SKIPPED_BY_USER]: 'skipped',
};

const GROUP_OF_MATCH = {
  strong: 'linked',
  weak: 'maybe_linked',
} as const;

/**
 * `rows` in the order of the statement, which the groups keep; `matches` has
 * the bill of the new rows that seem to be one already (HAN-80).
 */
export function toPreviewGroups(
  rows: BankTransaction[],
  shops: KnownShops,
  refs: SuggestedRefs,
  matches: Map<string, BankMatch>,
): PreviewGroupsDto {
  const groupOf = ({ id, status }: BankTransaction): keyof PreviewGroupsDto => {
    const match = matches.get(id);
    return match ? GROUP_OF_MATCH[match.level] : GROUP_OF[status];
  };
  const inGroup = (group: keyof PreviewGroupsDto): BankTransaction[] =>
    rows.filter((row) => groupOf(row) === group);
  const toGroup = (group: keyof PreviewGroupsDto): PreviewGroupDto => {
    const own = inGroup(group);
    return Object.assign(totalsOf(own), {
      rows: own.map((row) => toRow(row, shops, refs, matches.get(row.id))),
    });
  };
  return {
    new: toGroup('new'),
    linked: toGroup('linked'),
    maybe_linked: toGroup('maybe_linked'),
    already_imported: toGroup('already_imported'),
    skipped: Object.assign(toGroup('skipped'), {
      by_type: totalsByType(inGroup('skipped')),
    }),
  };
}

/** In the order of the enum, without the types that are absent. */
function totalsByType(rows: BankTransaction[]): PreviewTypeTotalsDto[] {
  return Object.values(BankTransactionType).flatMap((type) => {
    const own = rows.filter((row) => row.type === type);
    return own.length > 0 ? [Object.assign(totalsOf(own), { type })] : [];
  });
}

function totalsOf(rows: BankTransaction[]): PreviewTotalsDto {
  let out = 0n;
  let received = 0n;
  for (const { amount } of rows) {
    const cents = toCents(amount);
    if (cents < 0n) out += cents;
    else received += cents;
  }
  return {
    count: rows.length,
    sum_out: fromCents(out),
    sum_in: fromCents(received),
  };
}

function toRow(
  row: BankTransaction,
  shops: KnownShops,
  refs: SuggestedRefs,
  match: BankMatch | undefined,
): PreviewRowDto {
  const expense = row.type === BankTransactionType.EXPENSE;
  const shop = expense ? shops.get(row.raw_merchant) : undefined;
  // Cleaning is made for shops: it would spoil the text of a transfer.
  const cleaned = expense ? normalizeMerchant(row.raw_merchant) : null;
  return {
    id: row.id,
    type: row.type,
    operation_date: row.operation_date,
    booking_date: row.booking_date ?? null,
    amount: row.amount,
    currency: row.currency,
    original_amount: row.original_amount ?? null,
    original_currency: row.original_currency ?? null,
    merchant: shop?.name ?? cleaned?.display ?? row.raw_merchant,
    category: expense ? categoryOf(row, shop?.category, refs) : null,
    candidate_bill: match ? toCandidate(match) : null,
  };
}

function toCandidate({ bill, reasons }: BankMatch): CandidateBillDto {
  return {
    id: bill.id,
    bill_date: bill.bill_date,
    total_amount: bill.amount,
    currency: bill.currency,
    market_name: bill.market_name,
    created_by_name: bill.created_by_name,
    source: bill.source,
    reasons,
  };
}

/** What the shop remembers, else what the AI suggests while it is live. */
function categoryOf(
  row: BankTransaction,
  remembered: Omit<PreviewCategoryDto, 'confidence'> | null | undefined,
  refs: SuggestedRefs,
): PreviewCategoryDto | null {
  if (remembered) return { ...remembered, confidence: null };
  const target = liveTarget(suggestionOf(row), refs);
  if (!target) return null;
  return {
    category_id: target.category_id,
    sub_category_id: target.sub_category_id ?? null,
    source: MarketCategorySource.AI,
    confidence: row.category_confidence ?? null,
  };
}
