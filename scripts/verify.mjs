// `npm run verify`: runs every check (`verify:run`) unless this exact code already passed.
// The Stop hook calls the same command, so one green run counts for it too (HAN-285).
//
// "This exact code" = tracked and untracked files (not ignored ones), the installed packages and
// the Node major. Committing the same files does not change it. CI always runs the checks;
// `npm run verify -- --force` does too.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const INSTALLED = path.join(ROOT, 'node_modules', '.package-lock.json');

function git(args, env = {}) {
  return execFileSync('git', args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** Hash of the code as it is on disk, or null when it cannot be computed (then always verify). */
function fingerprint() {
  const dir = mkdtempSync(path.join(tmpdir(), 'verify-'));
  try {
    // A throwaway index: the real one, with whatever is staged, stays untouched.
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    git(['read-tree', 'HEAD'], env);
    git(['add', '-A'], env);
    const hash = createHash('sha256').update(git(['write-tree'], env));
    if (existsSync(INSTALLED)) hash.update(readFileSync(INSTALLED));
    return hash.update(process.versions.node.split('.')[0]).digest('hex');
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const always = Boolean(process.env.CI) || process.argv.includes('--force');
const before = fingerprint();
// Inside the git dir: never committed, and separate for every worktree.
const stamp =
  before && path.join(git(['rev-parse', '--absolute-git-dir']), 'verify-ok');

if (
  !always &&
  stamp &&
  existsSync(stamp) &&
  readFileSync(stamp, 'utf8') === before
) {
  console.log(
    'verify: this code already passed, nothing to run (npm run verify -- --force runs it again).',
  );
  process.exit(0);
}

// The last run decides: if this one is red or cut short, an earlier green one no longer counts.
if (stamp) rmSync(stamp, { force: true });
const { status } = spawnSync('npm', ['run', 'verify:run'], {
  cwd: ROOT,
  stdio: 'inherit',
});
// Files edited while the checks ran were not (all) checked: remember nothing then.
if (status === 0 && stamp && fingerprint() === before) {
  writeFileSync(stamp, before);
}
process.exit(status ?? 1);
