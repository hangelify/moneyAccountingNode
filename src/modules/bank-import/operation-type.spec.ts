import { BankCode } from '../../types/bank-code.enum';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { classifyOperation, initialStatus } from './operation-type';

const { EXPENSE, INCOME, TRANSFER, CASH_WITHDRAWAL, REFUND } =
  BankTransactionType;

type Case = [raw_merchant: string, amount: string, type: BankTransactionType];

// As maib prints them (test/fixtures/bank-statements/maib).
const PRINTED: Case[] = [
  ['A2A de intrare pe cardul 000000***0000', '10000.00', TRANSFER],
  ['A2A de iesire pe cardul 000000***0000', '-500.00', TRANSFER],
  ['P2P de iesire de pe cardul 000000***0000', '-9032.00', TRANSFER],
  ['Transfer MIA de iesire de pe contul 10000000001', '-703.50', TRANSFER],
  ['MAIB P2P', '-530.00', TRANSFER],
  ['ATM MAIB FOURCHETTE C', '-5005.00', CASH_WITHDRAWAL],
  ['Transfer RETURNAREA SUMEI ACHITATE DD 26.06.', '500.00', REFUND],
  ['Transfer Retragere Cashback', '76.65', INCOME],
  ['Achitare prin QR MIA Starnet', '-340.00', EXPENSE],
  ['Energocom', '-504.75', EXPENSE],
  ['LINELLA 222', '-55.69', EXPENSE],
  ['REWE Markt GmbH-Zw', '-831.16', EXPENSE],
];

const EDGE_CASES: Case[] = [
  // Not seen yet; transfers by analogy with A2A.
  ['P2P de intrare pe cardul 000000***0000', '100.00', TRANSFER],
  ['Transfer MIA de intrare pe contul 10000000001', '100.00', TRANSFER],
  ['MAIB P2P', '530.00', TRANSFER],
  // A known start with the opposite sign.
  ['ATM MAIB', '100.00', INCOME],
  ['Transfer RETURNAREA SUMEI ACHITATE', '-500.00', EXPENSE],
  ['Transfer Retragere Cashback', '-76.65', EXPENSE],
  // Alike, but not a rule.
  ['Transfer catre magazin', '-10.00', EXPENSE],
  ['ATMOSFERA', '-10.00', EXPENSE],
  ['MAIB P2PLUS', '-10.00', EXPENSE],
  ['CAFE ATM', '-10.00', EXPENSE],
  ['LINELLA 222', '55.69', INCOME],
  // Line breaks, case, diacritics.
  ['Transfer\nMIA  de iesire', '-10.00', TRANSFER],
  ['p2p DE IEȘIRE', '-10.00', TRANSFER],
  ['Transfer RETURNĂREA SUMEI', '10.00', REFUND],
  ['Transfer RETURNĂREA SUMEI'.normalize('NFD'), '10.00', REFUND],
  ['', '-10.00', EXPENSE],
  ['', '10.00', INCOME],
];

describe('classifyOperation', () => {
  it.each([...PRINTED, ...EDGE_CASES])(
    'reads %j of %s as %s',
    (raw_merchant, amount, type) => {
      expect(classifyOperation(BankCode.MAIB, { raw_merchant, amount })).toBe(
        type,
      );
    },
  );
});

describe('initialStatus', () => {
  it.each([
    [EXPENSE, BankTransactionStatus.NEW],
    [INCOME, BankTransactionStatus.SKIPPED],
    [TRANSFER, BankTransactionStatus.SKIPPED],
    [CASH_WITHDRAWAL, BankTransactionStatus.SKIPPED],
    [REFUND, BankTransactionStatus.SKIPPED],
  ])('starts %s as %s', (type, status) => {
    expect(initialStatus(type)).toBe(status);
  });
});
