/**
 * Promote a pre-1.0 package from the `next` dist-tag to `latest`.
 *
 * Pre-1.0 releases publish to `next`, so a version reaches an unpinned
 * `npm install` only after someone decides it is proven. Moving `latest` is
 * that decision, and this script is what makes it deliberate: it names the
 * packages it would move, and moves nothing without both an explicit package
 * name and --yes.
 *
 *   node scripts/promote-latest.mjs                      # show every package
 *   node scripts/promote-latest.mjs <pkg>                # show one
 *   node scripts/promote-latest.mjs <pkg> --yes          # promote it
 *   node scripts/promote-latest.mjs --all --yes          # promote everything
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

// fileURLToPath, not URL.pathname: the latter yields '/C:/...' on Windows and
// leaves spaces percent-encoded, so the package scan would silently find
// nothing and the script would report "nothing to promote".
const root = dirname(dirname(fileURLToPath(import.meta.url)));

// npm ships as npm.cmd on Windows and execFile does not consult PATHEXT.
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function publishable() {
  const out = [];
  for (const dir of ['packages', 'apps']) {
    const base = join(root, dir);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      const file = join(base, name, 'package.json');
      if (!existsSync(file)) continue;
      const pkg = JSON.parse(readFileSync(file, 'utf8'));
      if (pkg.private || !pkg.name?.startsWith('@adastracomputing/')) continue;
      out.push(pkg.name);
    }
  }
  return out.sort();
}

/** dist-tags for a package, or 'unpublished'. Any other failure throws. */
function tags(name) {
  try {
    const raw = execFileSync(NPM, ['view', name, 'dist-tags', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(raw || '{}');
  } catch (err) {
    const stderr = String(err?.stderr ?? '');
    if (stderr.includes('E404') || stderr.includes('404 Not Found')) return 'unpublished';
    // A network outage or a registry 5xx must not read as "nothing to do".
    throw new Error(`npm view ${name} failed: ${stderr.trim() || err.message}`);
  }
}

const args = process.argv.slice(2);
const confirm = args.includes('--yes');
const all = args.includes('--all');
const named = args.filter((a) => !a.startsWith('--'));

if (confirm && named.length === 0 && !all) {
  console.error(
    'Refusing to promote every package at once. Name the package, or pass --all deliberately.',
  );
  process.exit(2);
}

const names = named.length > 0 ? named : publishable();
let moved = 0;
const pending = [];
let downgradeFound = false;

for (const name of names) {
  const t = tags(name);
  if (t === 'unpublished') {
    console.log(`  ${name}: not published`);
    continue;
  }
  const { next, latest } = t;

  if (next && !latest) {
    // npm assigns `latest` only when no --tag is given, so a package first
    // published to `next` has no `latest` at all and plain `npm install <pkg>`
    // fails with notarget until this promotion runs.
    console.log(`  ${name}: NO latest TAG. 'npm install ${name}' fails until ${next} is promoted.`);
  } else if (!next || next === latest) {
    console.log(`  ${name}: latest=${latest ?? 'none'} nothing to promote`);
    continue;
  } else if (compare(next, latest) < 0) {
    console.error(`  ${name}: refusing next ${next}; it is OLDER than latest ${latest}`);
    downgradeFound = true;
    continue;
  }

  if (!confirm) {
    console.log(`    ${latest ?? 'none'} -> ${next}   (run with --yes to promote)`);
    continue;
  }
  pending.push({ name, next });
}

// Resolve every dist-tag before changing any of them. A --all promotion must
// not partially succeed before discovering that one package would downgrade.
if (confirm && downgradeFound) {
  console.error('No dist-tags changed. Fix the older next tag before promoting.');
  process.exitCode = 1;
} else if (confirm) {
  for (const { name, next } of pending) {
    execFileSync(NPM, ['dist-tag', 'add', `${name}@${next}`, 'latest'], { stdio: 'inherit' });
    console.log(`    promoted ${next} to latest`);
    moved += 1;
  }
  console.log(`\npromoted ${moved} package${moved === 1 ? '' : 's'}`);
} else if (downgradeFound) {
  process.exitCode = 1;
}

/** Compare npm SemVer versions, including prereleases. Build metadata does
 * not affect precedence; a prerelease is older than the matching release. */
function compare(a, b) {
  const parse = (v) => {
    const [core, prerelease] = String(v).split('+')[0].split('-', 2);
    return {
      core: core.split('.').map(Number),
      prerelease: prerelease?.split('.'),
    };
  };
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i += 1) {
    if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  }
  if (!x.prerelease && !y.prerelease) return 0;
  if (!x.prerelease) return 1;
  if (!y.prerelease) return -1;
  for (let i = 0; i < Math.max(x.prerelease.length, y.prerelease.length); i += 1) {
    const left = x.prerelease[i];
    const right = y.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return BigInt(left) < BigInt(right) ? -1 : 1;
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}
