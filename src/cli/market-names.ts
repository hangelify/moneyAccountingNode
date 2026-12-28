/**
 * `npm run markets:names` (HAN-74): records the names of existing markets and
 * merges duplicates. Runs compiled, from the production image too. Writes
 * only with --apply; see README, "Market names".
 */
import { parseArgs } from 'node:util';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../mikro-orm.config';
import { rebuildMarketNames, UnknownKeyError } from '../modules/market';

const USAGE = `Usage: npm run markets:names -- [--apply] [--skip <key>]...
  --apply       write the changes; a merge cannot be undone
  --skip <key>  leave the markets of this key as they are`;

type Result = Awaited<ReturnType<typeof rebuildMarketNames>>[number];

const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const quote = (name: string): string => `"${name}"`;

function readArgs(): { apply: boolean; skip: string[] } | null {
  try {
    const { values } = parseArgs({
      options: {
        apply: { type: 'boolean', default: false },
        skip: { type: 'string', multiple: true, default: [] },
      },
    });
    return values;
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n${USAGE}\n`);
    return null;
  }
}

function printHousehold({
  household_id,
  household_name,
  plan,
  error,
}: Result): void {
  print(`\n${quote(household_name)} (${household_id})`);
  if (error !== undefined) {
    print(`  FAILED, nothing written: ${error}`);
    return;
  }
  for (const { keys, keeper, losers } of plan.merges) {
    print(`  merge [${keys.join(', ')}] into ${quote(keeper.name)}:`);
    for (const { name, bills } of losers) {
      print(`    ${quote(name)}, bills: ${String(bills)}`);
    }
  }
  for (const { from, to, key } of plan.renames) {
    print(`  rename [${key}] ${quote(from)} to ${quote(to)}`);
  }
  for (const { name, keys } of plan.splits) {
    print(`  check ${quote(name)}, it has several keys: ${keys.join(', ')}`);
  }
  print(`  names to record or change: ${String(plan.names.length)}`);
}

async function main(): Promise<number> {
  const args = readArgs();
  if (!args) return 1;
  const orm = await MikroORM.init(createMikroOrmConfig());
  try {
    const results = await rebuildMarketNames(orm.em.fork(), args);
    results.forEach(printHousehold);
    const failed = results.filter((r) => r.error !== undefined).length;
    print(
      args.apply
        ? `\nWritten: ${String(results.length - failed)} household(s), failed: ${String(failed)}.`
        : '\nNothing was written. Run again with --apply to write this.',
    );
    return failed ? 1 : 0;
  } catch (err) {
    if (!(err instanceof UnknownKeyError)) throw err;
    process.stderr.write(`${err.message}\nNothing was written.\n`);
    return 1;
  } finally {
    await orm.close();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(
      `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
