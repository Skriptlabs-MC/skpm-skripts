import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadRegistry } from '../tools/lib/package.mjs';
import { publish } from '../tools/lib/publish.mjs';
import { makeRegistry, png, serve, tempDir, writePackage } from './helpers.mjs';

const root = await makeRegistry();
const TOKEN = 'ghp_secretvalue';
const UP = '/repos/Skriptlabs-MC/skpm-skripts';

/** A small GitHub: a registry, a fork that appears after a moment, branches and pull requests. */
async function mockGitHub({ push = false, publishedVersion, branch = false, open = false, login = 'SomeOne', owner = 'someone' } = {}) {
  const head = push ? UP : '/repos/me/skpm-skripts';
  let forkChecks = 0;
  const server = await serve((method, path) => {
    switch (`${method} ${path}`) {
      case `GET ${UP}`: return [200, { full_name: 'Skriptlabs-MC/skpm-skripts', default_branch: 'main', permissions: { push } }];
      case 'GET /user': return [200, { login }];
      case `GET ${UP}/git/ref/heads/main`: return [200, { object: { sha: 'basecommit' } }];
      case `GET ${UP}/git/commits/basecommit`: return [200, { tree: { sha: 'basetree' } }];
      case `GET ${UP}/contents/packages/demo/package.json?ref=basecommit`:
        return publishedVersion && [200, { content: Buffer.from(JSON.stringify({ version: publishedVersion, author: owner })).toString('base64') }];
      case `POST ${UP}/forks`: return [202, { full_name: 'me/skpm-skripts' }];
      case 'GET /repos/me/skpm-skripts/git/ref/heads/main': return forkChecks++ ? [200, {}] : undefined;
      case 'POST /repos/me/skpm-skripts/merge-upstream': return [409, { message: 'conflict' }];
      case `POST ${head}/git/blobs`: return [201, { sha: 'blob' }];
      case `POST ${head}/git/trees`: return [201, { sha: 'newtree' }];
      case `POST ${head}/git/commits`: return [201, { sha: 'newcommit' }];
      case `GET ${head}/git/ref/heads/skpm/demo`: return branch ? [200, {}] : undefined;
      case `PATCH ${head}/git/refs/heads/skpm/demo`: case `POST ${head}/git/refs`: return [200, {}];
      case `PATCH ${UP}/pulls/7`: case `POST ${UP}/pulls`: return [200, { html_url: 'https://github.example/pull/7' }];
      default: return path.startsWith(`${UP}/pulls?`) ? [200, open ? [{ number: 7 }] : []] : undefined;
    }
  });
  const run = (dir, settings) => publish(dir, {
    registry: loadRegistry(root), log: () => {}, pause: 1, env: { GITHUB_TOKEN: TOKEN, SKPM_GITHUB_API: server.url }, ...settings,
  });
  return { ...server, run, sent: (method, part) => server.requests.filter((request) => request.method === method && request.path.includes(part)) };
}

test('forks, commits only the package files and opens a pull request', async () => {
  const github = await mockGitHub();
  const dir = writePackage(join(tempDir(), 'my-repository'), { security: { status: 'llm-reviewed', risk: 0 } });
  writeFileSync(join(dir, 'README.md'), 'not part of the package');
  writeFileSync(join(dir, 'logo.png'), png());
  assert.equal(await github.run(dir, { message: 'Hello' }), 'https://github.example/pull/7');

  const [tree] = github.sent('POST', '/git/trees');
  assert.equal(tree.body.base_tree, 'basetree');
  assert.deepEqual(tree.body.tree.map((entry) => entry.path).sort(), ['CHANGELOG.md', 'logo.png', 'main.sk', 'package.json'].map((file) => `packages/demo/${file}`));
  assert.ok(tree.body.tree.every((entry) => entry.mode === '100644'));
  const blobs = github.sent('POST', '/git/blobs').map(({ body }) => Buffer.from(body.content, 'base64'));
  assert.ok(blobs.some((blob) => blob.equals(readFileSync(join(dir, 'main.sk')))));
  assert.ok(blobs.some((blob) => blob.equals(png())));
  assert.ok(!blobs.some((blob) => blob.includes('llm-reviewed')));
  assert.deepEqual(github.sent('POST', '/git/commits')[0].body.parents, ['basecommit']);
  assert.deepEqual(github.sent('POST', '/git/refs')[0].body, { ref: 'refs/heads/skpm/demo', sha: 'newcommit' });
  const [pull] = github.sent('POST', '/pulls');
  assert.equal(pull.body.head, 'me:skpm/demo');
  assert.equal(pull.body.title, 'Add demo 1.0.0');
  assert.match(pull.body.body, /## 1\.0\.0 - .*\n- Hello/);
  assert.ok(github.requests.every(({ headers }) => headers.authorization === `Bearer ${TOKEN}`));
});

test('with write access it uses a branch, and it updates an open pull request', async () => {
  const github = await mockGitHub({ push: true, publishedVersion: '0.9.0', branch: true, open: true });
  await github.run(writePackage(join(tempDir(), 'demo')));
  assert.equal(github.sent('POST', '/forks').length, 0);
  assert.equal(github.sent('PATCH', '/git/refs/heads/skpm/demo').length, 1);
  assert.equal(github.sent('PATCH', '/pulls/7')[0].body.title, 'Update demo 1.0.0');
  assert.equal(github.sent('POST', '/pulls').length, 0);
});

test('refuses a published version, an invalid package and a missing token without writing to GitHub', async () => {
  const github = await mockGitHub({ publishedVersion: '1.0.0' });
  await assert.rejects(github.run(writePackage(join(tempDir(), 'demo'))), /already published/);
  await assert.rejects(github.run(writePackage(join(tempDir(), 'demo'), { depends: ['nope'] })), /not in the registry/);
  await assert.rejects(github.run(writePackage(join(tempDir(), 'demo')), { env: {} }), /GITHUB_TOKEN is not set/);
  assert.ok(github.requests.every(({ method }) => method === 'GET'));
});

test('refuses a package of someone else, unless the user can write to the registry', async () => {
  const dir = () => writePackage(join(tempDir(), 'demo'));
  const fresh = await mockGitHub({ login: 'other' });
  await assert.rejects(fresh.run(dir()), /Set "author" to "other"/);
  // The published author counts, not the one in the uploaded file.
  const taken = await mockGitHub({ publishedVersion: '0.9.0', owner: 'victim' });
  await assert.rejects(taken.run(dir()), /demo belongs to the GitHub user victim/);
  for (const { requests } of [fresh, taken]) assert.ok(requests.every(({ method }) => method === 'GET'));
  const maintainer = await mockGitHub({ push: true, publishedVersion: '0.9.0', owner: 'victim' });
  assert.ok(await maintainer.run(dir()));
});

test('a dry run writes and sends nothing and needs no token', async () => {
  const github = await mockGitHub();
  const dir = writePackage(join(tempDir(), 'demo'));
  const lines = [];
  assert.equal(await github.run(dir, { dryRun: true, env: {}, log: (line) => lines.push(line) }), null);
  assert.match(lines.join('\n'), /packages\/demo\/main\.sk/);
  assert.equal(github.requests.length, 0);
  assert.ok(!existsSync(join(dir, 'CHANGELOG.md')));
});

test('the command line never prints the token', async () => {
  const { url } = await serve(() => [401, { message: `Bad credentials ${TOKEN}` }]);
  const child = spawn(process.execPath, [join(root, 'tools/skpm.mjs'), 'publish', writePackage(join(tempDir(), 'demo'))],
    { env: { ...process.env, GITHUB_TOKEN: TOKEN, SKPM_GITHUB_API: url } });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += data; });
  const code = await new Promise((done) => { child.on('close', done); });
  assert.equal(code, 1);
  assert.match(output, /GitHub answered 401/);
  assert.ok(!output.includes(TOKEN));
});
