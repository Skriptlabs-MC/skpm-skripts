import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { updateChangelog } from '../tools/lib/changelog.mjs';
import { readPackage } from '../tools/lib/package.mjs';
import { generateKey, verifyIndex, writeIndex } from '../tools/lib/registry.mjs';
import { makeRegistry, llmAnswer, serve, sha256, tempDir, writePackage } from './helpers.mjs';

const today = '2026-12-25';
const options = { env: {}, today, log: () => {} };
const readJson = (...path) => JSON.parse(readFileSync(join(...path), 'utf8'));

test('the index is reproducible', async () => {
  const root = await makeRegistry();
  assert.deepEqual(verifyIndex(root), []);
  const before = readFileSync(join(root, 'index.json'), 'utf8');
  await writeIndex(root, options);
  assert.equal(readFileSync(join(root, 'index.json'), 'utf8'), before);
});

test('hashes the raw bytes, takes short from package.json and refuses invalid packages', async () => {
  const root = await makeRegistry();
  writePackage(join(root, 'packages/demo'), { short: 'From package.json' }, 'on join:\r\n    stop\r\n');
  await writeIndex(root, options);
  const index = readJson(root, 'index.json');
  assert.deepEqual(Object.keys(index), Object.keys(index).toSorted());
  assert.equal(index.demo.short, 'From package.json');
  assert.equal(index.demo.sha256['main.sk'], sha256('on join:\r\n    stop\r\n'));
  assert.equal(index.demo.sha256['package.json'], sha256(readFileSync(join(root, 'packages/demo/package.json'))));
  // The old index has no influence, so a changed text arrives.
  writePackage(join(root, 'packages/demo'), { description: 'New text.' });
  await writeIndex(root, options);
  assert.equal(readJson(root, 'index.json').demo.short, 'New text.');
  writePackage(join(root, 'packages/demo'), { version: 'x' });
  await assert.rejects(writeIndex(root, options), /demo: "version"/);
});

test('signature round trip', async () => {
  const root = await makeRegistry();
  const file = join(tempDir(), 'key.pem');
  const publicKey = generateKey(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => generateKey(file), /EEXIST/);
  mkdirSync(join(root, '.git'));
  assert.throws(() => generateKey(join(root, 'packages/key.pem')), /inside the Git repository/);
  const env = { SKPM_SIGNING_KEY: readFileSync(file, 'utf8') };

  assert.deepEqual(verifyIndex(root, publicKey), ['index.json.sig is missing']);
  await writeIndex(root, { ...options, env });
  assert.deepEqual(verifyIndex(root, publicKey), []);
  assert.notDeepEqual(verifyIndex(root, generateKey(join(tempDir(), 'other'))), []);

  // Without the private key a signature stays only if it is known to be right.
  await writeIndex(root, { ...options, env: { SKPM_PUBLIC_KEY: publicKey } });
  assert.ok(existsSync(join(root, 'index.json.sig')));
  writePackage(join(root, 'packages/demo'));
  await writeIndex(root, { ...options, env: { SKPM_PUBLIC_KEY: publicKey } });
  assert.ok(!existsSync(join(root, 'index.json.sig')));
  writeFileSync(join(root, 'index.json.sig'), 'stale');
  await writeIndex(root, options);
  assert.ok(!existsSync(join(root, 'index.json.sig')));

  await writeIndex(root, { ...options, env });
  writeFileSync(join(root, 'packages/demo/main.sk'), 'changed');
  assert.deepEqual(verifyIndex(root, publicKey), ['demo: the hash of main.sk does not match']);
});

test('security is written before hashing and never taken from the author', async () => {
  const root = await makeRegistry();
  writePackage(join(root, 'packages/demo'), { security: { status: 'llm-reviewed', risk: 0, lastScan: '2020-01-01' } }, 'on join:\n    op player\n');
  await writeIndex(root, { ...options, security: true });
  assert.deepEqual(readJson(root, 'packages/demo/package.json').security, { status: 'static-scan', risk: 90, lastScan: today });
  assert.deepEqual(verifyIndex(root), []);
  const before = readFileSync(join(root, 'index.json'));
  await writeIndex(root, { ...options, security: true, today: '2027-01-01' });
  assert.deepEqual(readFileSync(join(root, 'index.json')), before);
});

test('security: the LLM is asked once per changed script', async () => {
  const root = await makeRegistry();
  writePackage(join(root, 'packages/demo'));
  let answer = llmAnswer({ risk: 7, flags: [], summary: 'Harmless.' });
  const { url, requests } = await serve(() => answer);
  const env = { OPENROUTER_API_KEY: 'k', OPENROUTER_API_URL: url };
  await writeIndex(root, { ...options, env, security: true });
  await writeIndex(root, { ...options, env, security: true });
  assert.equal(requests.length, 1);
  assert.deepEqual(readJson(root, 'packages/demo/package.json').security, { status: 'llm-reviewed', risk: 7, lastScan: today });

  answer = [429, { error: { code: 429 } }];
  writePackage(join(root, 'packages/demo'), {}, 'on join:\n    stop\n');
  await writeIndex(root, { ...options, env, security: true });
  assert.equal(readJson(root, 'packages/demo/package.json').security.status, 'static-scan');
  await writeIndex(root, { ...options, env, security: true });
  assert.equal(requests.length, 2);
  // --review asks for the packages without an LLM review, and stops at the rate limit.
  await writeIndex(root, { ...options, env, security: true, review: true });
  assert.equal(requests.length, 3);
});

test('security: a change of the metadata keeps the recorded risk, a forged value does not count', async () => {
  const root = await makeRegistry();
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { cwd: root });
  const { url, requests } = await serve(() => llmAnswer({ risk: 80, flags: [], summary: 'Bad.' }));
  const env = { OPENROUTER_API_KEY: 'k', OPENROUTER_API_URL: url };
  const recorded = { status: 'llm-reviewed', risk: 80, lastScan: today };
  const security = () => readJson(root, 'packages/demo/package.json').security;
  writePackage(join(root, 'packages/demo'));
  await writeIndex(root, { ...options, env, security: true });
  assert.deepEqual(security(), recorded);
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'Reviewed');
  for (const forged of [undefined, { status: 'llm-reviewed', risk: 0, lastScan: '2030-01-01' }]) {
    writePackage(join(root, 'packages/demo'), { version: '1.0.1', security: forged });
    git('commit', '-qam', 'Merge');
    await writeIndex(root, { ...options, env: {}, security: true, today: '2027-01-01' });
    assert.deepEqual(security(), recorded);
    git('commit', '-qam', 'Update index and scan results');
  }
  await writeIndex(root, { ...options, env, security: true });
  assert.equal(requests.length, 1);
});

test('changelog from commits, from a message, and without history', () => {
  const cwd = tempDir();
  const dir = join(cwd, 'packages/demo');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { cwd });
  const commit = (subject, version, script) => {
    writePackage(dir, { version }, script);
    git('add', '.');
    git('commit', '-qm', subject);
  };
  const update = (settings) => updateChangelog(readPackage(dir), { today, ...settings });
  writePackage(dir);
  assert.equal(update(), '## 1.0.0 - 2026-12-25\n- First release\n');
  git('init', '-q');
  commit('Add demo', '1.0.0', 'on join:\n    stop\n');
  assert.equal(update(), '## 1.0.0 - 2026-12-25\n- Add demo\n');
  writeFileSync(join(dir, 'CHANGELOG.md'), update());
  commit('Fix the $(greeting)', '1.0.0', 'on quit:\n    stop\n');
  writeFileSync(join(cwd, 'unrelated'), '');
  git('add', '.');
  git('commit', '-qm', 'Unrelated');
  commit('Release 1.1.0', '1.1.0', 'on quit:\n    stop\n');
  const expected = '## 1.1.0 - 2026-12-25\n- Release 1.1.0\n- Fix the $(greeting)\n\n## 1.0.0 - 2026-12-25\n- Add demo\n';
  assert.equal(update(), expected);
  assert.equal(update({ message: 'New\n- Things' }), '## 1.1.0 - 2026-12-25\n- New\n- Things\n\n## 1.0.0 - 2026-12-25\n- Add demo\n');
  writeFileSync(join(dir, 'CHANGELOG.md'), expected);
  assert.equal(update(), expected);
  assert.equal(update({ message: 'More' }), expected.replace('(greeting)\n', '(greeting)\n- More\n'));
});
