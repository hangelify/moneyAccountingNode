import {
  UniqueConstraintViolationException,
  type EntityManager,
} from '@mikro-orm/core';
import {
  BANK_IMPORTS_FILE_UNIQUE,
  type BankImport,
} from '../../entities/bank-import.entity';
import { BankCode } from '../../types/bank-code.enum';
import { BankStatementFormat } from '../../types/bank-statement-format.enum';
import { BankImportService } from './bank-import.service';

const repeatedFile = (): Error =>
  new UniqueConstraintViolationException(
    Object.assign(new Error('duplicate key'), {
      constraint: BANK_IMPORTS_FILE_UNIQUE,
    }),
  );

// The import that held the file is cancelled between the refusal of the
// unique index and the search for it (HAN-68): too narrow a gap to hit with a
// real database. Everything else is in bank-import.int-spec.ts.
describe('BankImportService.create, the file is let go meanwhile', () => {
  const setup = (flush: jest.Mock): Promise<{ id: string }> => {
    const em = {
      fork: () => em,
      getReference: (_: unknown, id: string) => ({ id }),
      persist: (created: BankImport) => {
        created.id = 'import-id';
      },
      flush,
      findOne: jest.fn().mockResolvedValue(null),
    };
    const service = new BankImportService(em as unknown as EntityManager);
    return service.create({
      householdId: 'household-id',
      userId: 'user-id',
      bank: BankCode.MAIB,
      format: BankStatementFormat.PDF,
      fileSha256: 'a'.repeat(64),
    });
  };

  it('tries once more', async () => {
    const flush = jest.fn().mockRejectedValueOnce(repeatedFile());
    await expect(setup(flush)).resolves.toEqual({ id: 'import-id' });
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it('gives up after the second refusal', async () => {
    const err = repeatedFile();
    const flush = jest.fn().mockRejectedValue(err);
    await expect(setup(flush)).rejects.toBe(err);
    expect(flush).toHaveBeenCalledTimes(2);
  });
});
