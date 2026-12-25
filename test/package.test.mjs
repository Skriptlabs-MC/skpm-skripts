import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadRegistry, readPackage, validatePackage } from '../tools/lib/package.mjs';
import { makeRegistry, png, tempDir, writePackage } from './helpers.mjs';

const root = await makeRegistry();
const check = (dir, others = {}) => {
  const pkg = readPackage(dir);
  return validatePackage(pkg, new Map([...loadRegistry(root), ...Object.entries(others), [pkg.meta?.name, pkg.meta ?? {}]]));
};
const checkMeta = (meta, others) => check(writePackage(join(tempDir(), 'demo'), meta), others);

test('accepts the packages of a registry and a complete package', () => {
  for (const name of loadRegistry(root).keys()) assert.deepEqual(check(join(root, 'packages', name)), [], name);
  const dir = writePackage(join(tempDir(), 'demo'), {
    short: 'Demo', conflicts: ['warpsystem'], depends: ['homesystem'], pluginDepends: { SkBee: '>=2.8.0', Vault: '1.7' }, website: 'https://example.org',
    media: { logo: 'https://sk.efenow.xyz/logos/demo', youtube: 'https://youtu.be/x', screenshots: ['https://example.org/a.png'] },
  });
  writeFileSync(join(dir, 'logo.png'), png());
  writeFileSync(join(dir, 'CHANGELOG.md'), '## 1.0.0 - 2026-12-25\n- First\n');
  assert.deepEqual(check(dir), []);
});

test('rejects wrong fields', () => {
  const cases = [
    [{ name: 'other' }, /folder name/], [{ name: '../x' }, /"name"/], [{ version: '1.0-beta' }, /"version"/], [{ version: 1 }, /"version"/],
    [{ skript: '^2.7' }, /"skript"/], [{ skript: '<3' }, /"skript"/], [{ pluginDepends: { Vault: '~1' } }, /"pluginDepends"/], [{ tags: [] }, /"tags"/],
    [{ tags: ['A b'] }, /"tags"/], [{ depends: 'x' }, /"depends"/], [{ depends: ['nope'] }, /not in the registry/], [{ conflicts: ['nope'] }, /not in the registry/],
    [{ depends: ['demo'] }, /itself/], [{ depends: ['warpsystem'], conflicts: ['warpsystem'] }, /both/], [{ website: 'javascript:alert(1)' }, /"website"/],
    [{ media: { logo: 'https://evil.example/x.png' } }, /"media.logo"/], [{ media: { youtube: 'https://evil.example' } }, /YouTube/],
    [{ description: 'a\u202eb' }, /"description"/], [{ description: undefined }, /"description" is missing/], [{ author: 'two words' }, /"author"/], [{ author: '-x' }, /"author"/], [{ extra: 1 }, /unknown field "extra"/],
  ];
  for (const [meta, error] of cases) assert.match(checkMeta(meta).join('\n'), error, JSON.stringify(meta));
});

test('rejects names that are reserved or look like another package', () => {
  for (const name of ['__proto__', 'constructor', 'CON']) assert.match(check(writePackage(join(tempDir(), name), { name })).join(), /reserved/);
  assert.match(check(writePackage(join(tempDir(), 'HomeSystem'), { name: 'HomeSystem' })).join(), /upper and lower case/);
});

test('finds circular dependencies', () => {
  const errors = checkMeta({ depends: ['a'] }, { a: { depends: ['b'] }, b: { depends: ['a', 'demo'] } });
  assert.deepEqual(errors, ['circular dependency: demo -> a -> b -> demo']);
});

test('rejects wrong files', () => {
  const make = () => writePackage(join(tempDir(), 'demo'));
  const withFile = (name, content) => {
    const dir = make();
    writeFileSync(join(dir, name), content);
    return check(dir).join('\n');
  };
  assert.match(withFile('evil.jar', 'x'), /not allowed/);
  assert.match(withFile('main.sk', Buffer.from([0xff, 0xfe])), /UTF-8/);
  assert.match(withFile('main.sk', ' \n'), /empty/);
  assert.match(withFile('main.sk', 'a'.repeat(257 * 1024)), /larger than 256 KiB/);
  assert.match(withFile('package.json', '{'), /not valid JSON/);
  assert.match(withFile('package.json', '[]'), /object/);
  assert.match(withFile('CHANGELOG.md', '## 0.9.0 - 2026-01-01\n- x\n'), /section for version 1.0.0/);
  assert.match(withFile('CHANGELOG.md', '## 1.0.0\n- x\n'), /must look like/);
  assert.match(withFile('logo.png', '<svg/>'), /valid PNG/);
  assert.match(withFile('logo.png', Buffer.concat([png(), Buffer.from('trailing')])), /valid PNG/);
  assert.match(withFile('logo.png', png().subarray(0, -12)), /valid PNG/);
  assert.match(withFile('logo.png', Buffer.concat([png(), Buffer.alloc(256 * 1024)])), /larger/);

  const dir = make();
  symlinkSync('/etc/passwd', join(dir, 'CHANGELOG.md'));
  assert.match(check(dir).join(), /regular file/);
});

test('command line: init makes a valid package, validate and scan report', () => {
  const cwd = tempDir();
  const skpm = (...args) => spawnSync(process.execPath, [join(root, 'tools/skpm.mjs'), ...args], { cwd, encoding: 'utf8' });
  assert.equal(skpm('init', 'fresh').status, 0);
  assert.equal(skpm('init', 'fresh').status, 1);
  assert.equal(skpm('init', '../x').status, 1);
  assert.equal(skpm('validate', 'fresh').status, 0);
  writePackage(join(cwd, 'demo'), { version: 'x' }, 'on join:\n    op player\n');
  assert.equal(skpm('validate', 'demo').status, 1);
  assert.match(skpm('scan', 'demo').stdout, /risk 90, needs a staff review\n {2}line 2/);
  assert.equal(skpm('constructor').status, 1);
});

test('command line: --changed selects packages by commit', () => {
  const cwd = tempDir();
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { cwd });
  writePackage(join(cwd, 'packages/demo'));
  writePackage(join(cwd, 'packages/other'), { name: 'other' });
  writeFileSync(join(cwd, 'index.json'), '{}');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'a');
  writeFileSync(join(cwd, 'packages/demo/main.sk'), 'on join:\n    op player\n');
  git('commit', '-qam', 'b');
  const { stdout, stderr } = spawnSync(process.execPath, [join(root, 'tools/skpm.mjs'), 'scan', '--changed', 'HEAD^1'], { cwd, encoding: 'utf8' });
  assert.match(stdout, /demo: risk 90/, stderr);
  assert.doesNotMatch(stdout, /other/);
});
