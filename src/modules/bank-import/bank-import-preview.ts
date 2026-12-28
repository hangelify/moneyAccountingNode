import { normalizeMerchant } from '../../common/utils/merchant-name';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import type { MarketService } from '../market';
import type {
  PreviewGroupDto,
  PreviewGroupsDto,
  PreviewRowDto,
  PreviewTotalsDto,
  PreviewTypeTotalsDto,
} from './dto/bank-import-preview.dto';
import { fromCents, toCents } from './statement/maib-values';

/** The household's shops by the bank's text of an expense. */
export type KnownShops = Awaited<ReturnType<MarketService['findByNames']>>;

/** A pending import has no created or linked rows: bills come with confirming. */
const GROUP_OF: Record<BankTransactionStatus, keyof PreviewGroupsDto> = {
  [BankTransactionStatus.NEW]: 'new',
  [BankTransactionStatus.CREATED]: 'linked',
  [BankTransactionStatus.LINKED]: 'linked',
  [BankTransactionStatus.ALREADY_IMPORTED]: 'already_imported',
  [BankTransactionStatus.SKIPPED]: 'skipped',
  [BankTransactionStatus.SKIPPED_BY_USER]: 'skipped',
};

/** `rows` in the order of the statement, which the groups keep. */
export function toPreviewGroups(
  rows: BankTransaction[],
  shops: KnownShops,
): PreviewGroupsDto {
  const inGroup = (group: keyof PreviewGroupsDto): BankTransaction[] =>
    rows.filter(({ status }) => GROUP_OF[status] === group);
  const toGroup = (group: keyof PreviewGroupsDto): PreviewGroupDto => {
    const own = inGroup(group);
    return Object.assign(totalsOf(own), {
      rows: own.map((row) => toRow(row, shops)),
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

function toRow(row: BankTransaction, shops: KnownShops): PreviewRowDto {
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
    category: shop?.category ?? null,
    candidate_bill: null,
  };
}
