import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const script = fileURLToPath(new URL('./promote-latest.mjs', import.meta.url));

function runPromotion(tags, names) {
  const dir = mkdtempSync(join(tmpdir(), 'aer-promotion-test-'));
  const marker = join(dir, 'writes');
  const npm = join(dir, 'npm');
  writeFileSync(npm, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'view') {
  console.log(JSON.stringify(JSON.parse(process.env.AER_TEST_TAGS)[args[1]]));
} else if (args[0] === 'dist-tag' && args[1] === 'add') {
  appendFileSync(process.env.AER_TEST_WRITES, args[2] + '\\n');
} else {
  process.exit(2);
}
`);
  chmodSync(npm, 0o755);
  try {
    const result = spawnSync(process.execPath, [script, ...names, '--yes'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        AER_TEST_TAGS: JSON.stringify(tags),
        AER_TEST_WRITES: marker,
      },
    });
    return { result, writes: existsSync(marker) ? readFileSync(marker, 'utf8') : '' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('an older next tag blocks every --yes change, even for another eligible package', () => {
  for (const names of [['@adastracomputing/aer', '@adastracomputing/aer-hooks'],
    ['@adastracomputing/aer-hooks', '@adastracomputing/aer']]) {
    const { result, writes } = runPromotion({
      '@adastracomputing/aer': { next: '0.4.0', latest: '0.5.0' },
      '@adastracomputing/aer-hooks': { next: '0.6.0', latest: '0.5.0' },
    }, names);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No dist-tags changed/);
    assert.equal(writes, '');
  }
});

test('an eligible newer next tag can still be promoted', () => {
  const { result, writes } = runPromotion({
    '@adastracomputing/aer': { next: '0.6.0', latest: '0.5.0' },
  }, ['@adastracomputing/aer']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(writes, '@adastracomputing/aer@0.6.0\n');
});

test('a prerelease next tag cannot replace its stable latest version', () => {
  const { result, writes } = runPromotion({
    '@adastracomputing/aer': { next: '0.6.0-rc.2', latest: '0.6.0' },
  }, ['@adastracomputing/aer']);
  assert.equal(result.status, 1);
  assert.equal(writes, '');
});
