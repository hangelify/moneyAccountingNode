import type { EntityManager } from '@mikro-orm/core';
import { Logger } from '@nestjs/common';
import { BillStatus } from '../../types/bill-status.enum';
import { Bill } from '../../entities/bill.entity';
import { BillDuplicatesService } from './bill-duplicates.service';

describe('BillDuplicatesService.linkAsDuplicate', () => {
  it('throws on a bill without an id and issues no query or update', async () => {
    const findOne = jest.fn();
    const nativeUpdate = jest.fn();
    const em = { findOne, nativeUpdate } as unknown as EntityManager;
    const service = new BillDuplicatesService(em);

    await expect(
      service.linkAsDuplicate(em, new Bill(), 'other-id', 'household-1'),
    ).rejects.toThrow('flushed');

    expect(findOne).not.toHaveBeenCalled();
    expect(nativeUpdate).not.toHaveBeenCalled();
  });
});

describe('BillDuplicatesService.candidatesForBill', () => {
  const em = {} as unknown as EntityManager;

  function billOf(status: BillStatus, inferred: boolean): Bill {
    const bill = new Bill();
    bill.id = 'bill-1';
    bill.status = status;
    bill.amount = 12.5;
    bill.bill_date = '2026-12-01';
    bill.bill_date_inferred = inferred;
    return bill;
  }

  it('asks fiscal ids only for a draft with an inferred date', async () => {
    const service = new BillDuplicatesService(em);
    const find = jest.spyOn(service, 'findCandidates').mockResolvedValue([]);
    const bill = billOf(BillStatus.DRAFT, true);

    await service.candidatesForBill('hid', bill);

    expect(find).toHaveBeenCalledWith('hid', service.probeOf(bill), {
      excludeBillId: 'bill-1',
      fiscalOnly: true,
    });
  });

  it('matches on amount and date for a confirmed bill', async () => {
    const service = new BillDuplicatesService(em);
    const find = jest.spyOn(service, 'findCandidates').mockResolvedValue([]);

    await service.candidatesForBill('hid', billOf(BillStatus.CONFIRMED, true));

    expect(find.mock.calls[0]?.[2]).toMatchObject({ fiscalOnly: false });
  });

  it('passes limit through', async () => {
    const service = new BillDuplicatesService(em);
    const find = jest.spyOn(service, 'findCandidates').mockResolvedValue([]);

    await service.candidatesForBill('hid', billOf(BillStatus.DRAFT, false), {
      limit: 1,
    });

    expect(find.mock.calls[0]?.[2]).toMatchObject({ limit: 1 });
  });

  it('answers [] when the look-up throws', async () => {
    const service = new BillDuplicatesService(em);
    jest.spyOn(service, 'findCandidates').mockRejectedValue(new Error('db'));
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(
      service.candidatesForBill('hid', billOf(BillStatus.DRAFT, false)),
    ).resolves.toEqual([]);
  });
});
