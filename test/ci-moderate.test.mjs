import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { META, SCRIPT, llmAnswer, makeRegistry, serve } from './helpers.mjs';

const root = await makeRegistry();
const REPO = '/repos/o/r';
const FINE = llmAnswer({ risk: 5, flags: [], summary: 'Harmless. @everyone `<img src=x>`' });

/**
 * Runs the moderation for one open pull request with these files: {path: content or {content, mode}}. `fails` is a
 * pattern for "METHOD path" of requests that GitHub refuses.
 */
async function run(files, { changed, comments = [], answer = FINE, fails, key = 'k', login = 'SomeOne', moved = false, env = {}, labels = ['auto-pass'], known = ['auto-pass', 'staff-review'] } = {}) {
  const entries = Object.entries(files).map(([path, file]) => ({ path, mode: '100644', ...(typeof file === 'object' ? file : { content: file }) }));
  const tree = (prefix) => {
    const names = new Map();
    for (const entry of entries.filter(({ path }) => path.startsWith(prefix))) {
      const [name, ...rest] = entry.path.slice(prefix.length).split('/');
      names.set(name, rest.length ? { path: name, type: 'tree', mode: '040000', sha: `tree:${prefix}${name}/` }
        : { path: name, type: entry.mode === '160000' ? 'commit' : 'blob', mode: entry.mode, size: Buffer.byteLength(entry.content), sha: `blob:${entry.path}` });
    }
    return [200, { tree: [...names.values()] }];
  };
  const set = new Set(labels);
  const created = [];
  const posted = [];
  let reads = 0;
  const github = await serve((method, path, body) => {
    if (fails?.test(`${method} ${path}`)) return [403, { message: 'Resource not accessible' }];
    if (path.startsWith(`${REPO}/pulls?`)) return [200, [{ number: 3 }]];
    if (path === `${REPO}/pulls/3`) return [200, { number: 3, changed_files: (changed ?? entries).length, user: { login }, head: { sha: moved && reads++ ? 'newersha' : 'headsha' } }];
    if (path.startsWith(`${REPO}/pulls/3/files`)) return [200, changed ?? entries.map((entry) => ({ filename: entry.path, status: 'added' }))];
    if (path === `${REPO}/git/commits/headsha`) return [200, { tree: { sha: 'tree:' } }];
    if (path.startsWith(`${REPO}/git/trees/tree:`)) return tree(path.slice(`${REPO}/git/trees/tree:`.length));
    if (path.startsWith(`${REPO}/git/blobs/blob:`)) {
      const entry = entries.find((item) => path.endsWith(`blob:${item.path}`));
      return [200, { content: Buffer.from(entry.content).toString('base64') }];
    }
    if (method === 'GET' && path.startsWith(`${REPO}/labels/`)) return known.includes(path.split('/').at(-1)) ? [200, {}] : undefined;
    if (path === `${REPO}/labels`) return created.push(body.name) && [201, {}];
    if (method === 'DELETE') return set.delete(path.split('/').at(-1)) ? [200, []] : undefined;
    if (path === `${REPO}/issues/3/labels`) return body.labels.forEach((label) => set.add(label)) ?? [200, []];
    if (method === 'GET' && path.startsWith(`${REPO}/issues/3/comments`)) return [200, comments];
    posted.push({ method, path, body: body.body });
    return [200, {}];
  });
  const llm = await serve(() => answer);
  const child = spawn(process.execPath, [join(root, 'tools/ci-moderate.mjs')], { env: {
    PATH: process.env.PATH, GITHUB_TOKEN: 'tok', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: github.url, OPENROUTER_API_KEY: key, OPENROUTER_API_URL: llm.url, ...env,
  } });
  let stderr = '';
  child.stderr.on('data', (data) => { stderr += data; });
  const code = await new Promise((done) => { child.on('close', done); });
  return { code, stderr, labels: [...set], created, posted, comment: posted[0]?.body ?? '', calls: llm.requests.length };
}
const demo = (extra = {}, meta = {}, script = SCRIPT) => ({ 'packages/demo/package.json': JSON.stringify({ ...META, ...meta }), 'packages/demo/main.sk': script, ...extra });
const home = (change = {}) => {
  const [meta, script] = ['package.json', 'main.sk'].map((file) => readFileSync(join(root, 'packages/homesystem', file), 'utf8'));
  return { 'packages/homesystem/package.json': JSON.stringify({ ...JSON.parse(meta), version: '1.0.1', ...change }), 'packages/homesystem/main.sk': script };
};
const byBot = (body) => ({ id: 9, user: { login: 'github-actions[bot]' }, body });

test('a harmless package gets auto-pass and one comment without active content', async () => {
  const { code, stderr, labels, posted, comment, calls } = await run(demo());
  assert.equal(code, 0, stderr);
  assert.deepEqual(labels, ['auto-pass']);
  assert.deepEqual(posted.map(({ method }) => method), ['POST']);
  assert.match(comment, /LLM review by `z-ai\/glm-5\.3:free`/);
  assert.match(comment, /`Harmless\. @everyone <img src=x>`/);
  assert.match(comment, /opened by `SomeOne`/);
  assert.match(comment, /gh pr merge 3 --match-head-commit headsha/);
  assert.equal(calls, 1);
});

test('a commit is reviewed once, and a forged comment does not count', async () => {
  const { comment } = await run(demo());
  const done = await run(demo(), { comments: [byBot(comment)] });
  assert.deepEqual([done.posted, done.calls, done.labels], [[], 0, ['auto-pass']]);
  const forged = await run(demo(), { comments: [{ id: 8, user: { login: 'someone' }, body: comment }] });
  assert.deepEqual([forged.posted[0].method, forged.calls], ['POST', 1]);

  // The comment is for another commit now. The same package needs no new LLM call, but a new description does.
  const state = JSON.parse(Buffer.from(comment.split(' ')[2], 'base64'));
  const old = byBot(comment.replace(comment.split(' ')[2], Buffer.from(JSON.stringify({ ...state, sha: 'old' })).toString('base64')));
  const same = await run(demo({}, { version: '1.0.1' }), { comments: [old] });
  assert.deepEqual([same.posted[0].method, same.posted[0].path, same.calls], ['PATCH', `${REPO}/issues/comments/9`, 0]);
  assert.match(same.comment, /LLM review by/);
  assert.equal((await run(demo({}, { description: 'New.' }), { comments: [old] })).calls, 1);
  // By hand, a review can be repeated.
  assert.equal((await run(demo(), { comments: [byBot(comment)], env: { PULL_REQUEST: '3' } })).posted.length, 1);
  assert.equal((await run(demo(), { env: { PULL_REQUEST: '4' } })).posted.length, 0);
});

test('a pull request that changes during the review keeps no label', async () => {
  const { labels, posted } = await run(demo(), { moved: true });
  assert.deepEqual([labels, posted], [[], []]);
});

test('unsafe code gets staff-review even if the LLM likes it', async () => {
  const { labels, comment } = await run(demo({}, {}, 'on join:\n    op player\n'));
  assert.deepEqual(labels, ['staff-review']);
  assert.match(comment, /line 2: Gives or removes operator status/);
});

test('no LLM answer means staff review, no key means a static result that says so', async () => {
  const limited = await run(demo(), { answer: [429, {}] });
  assert.deepEqual(limited.labels, ['staff-review']);
  assert.match(limited.comment, /rate limit/);
  assert.equal(limited.calls, 1);
  const keyless = await run(demo(), { key: '' });
  assert.deepEqual(keyless.labels, ['auto-pass']);
  assert.match(keyless.comment, /\*\*No LLM review took place\*\*/);
});

test('an unchanged script is not sent to the LLM', async () => {
  const { labels, calls, comment } = await run(home(), { login: 'Owner' });
  assert.equal(calls, 0);
  assert.deepEqual(labels, ['auto-pass'], comment);
  assert.match(comment, /script did not change/);
});

test('only the owner of a package passes automatically', async () => {
  const cases = [[home(), 'stranger'], [home({ author: 'stranger' }), 'stranger'], [home({ author: 'stranger' }), 'owner'], [demo(), 'stranger']];
  for (const [files, login] of cases) {
    const { labels, comment } = await run(files, { login });
    assert.deepEqual(labels, ['staff-review'], login);
    assert.match(comment, /belongs to|author of/);
  }
});

test('a security field of the author goes to the staff', async () => {
  const forged = { status: 'llm-reviewed', risk: 0, lastScan: '2026-01-01' };
  for (const [files, login] of [[demo({}, { security: forged }), 'someone'], [home({ security: forged }), 'owner']]) {
    const { labels, comment } = await run(files, { login });
    assert.deepEqual(labels, ['staff-review']);
    assert.match(comment, /its own "security" field/);
  }
  assert.deepEqual((await run(home({ security: undefined }), { login: 'owner' })).labels, ['auto-pass']);
});

test('unexpected files, links, traversal and deletions go to the staff', async () => {
  const cases = [
    demo({ '.github/workflows/x.yml': 'on: push' }), demo({ 'index.json': '{}' }), demo({ 'packages/demo/evil.js': 'x' }),
    demo({ 'packages/demo/sub/main.sk': 'x' }), demo({ 'packages/demo/main.sk': { content: '/etc/passwd', mode: '120000' } }),
    demo({ 'packages/demo/main.sk': { content: 'x', mode: '100755' } }), demo({ 'packages/demo/CHANGELOG.md': { content: '', mode: '160000' } }),
    { 'packages/../tools/skpm.mjs': 'x' }, { 'packages/..\\x/main.sk': 'x' }, { 'packages/`$(id)`/main.sk': 'x' }, { 'README.md': 'x' },
  ];
  for (const files of cases) {
    const { code, stderr, labels, comment } = await run(files);
    assert.equal(code, 0, stderr);
    assert.deepEqual(labels, ['staff-review'], Object.keys(files).join());
    assert.doesNotMatch(comment, /`\$\(id\)`/);
  }
  const removed = await run(demo(), { changed: [{ filename: 'packages/demo/main.sk', status: 'removed' }] });
  assert.deepEqual(removed.labels, ['staff-review']);
});

test('the first run creates the labels, and a refused label does not stop the comment', async () => {
  assert.deepEqual((await run(demo(), { known: [] })).created, ['auto-pass', 'staff-review']);
  const { code, posted, comment } = await run(demo(), { known: [], fails: /^POST .*labels$/ });
  assert.equal(code, 1);
  assert.equal(posted.length, 1);
  // The commit is not stored as done, so that the next run tries again.
  assert.equal(JSON.parse(Buffer.from(comment.split(' ')[2], 'base64')).sha, undefined);
});

test('a failure never leaves auto-pass behind', async () => {
  const { code, labels, comment } = await run(demo(), { fails: /\/files/ });
  assert.equal(code, 1);
  assert.deepEqual(labels, ['staff-review']);
  assert.match(comment, /the moderation failed/);
});

test('the risk of an unchanged script includes the recorded one', async () => {
  const file = join(root, 'packages/homesystem/package.json');
  const before = readFileSync(file);
  const meta = JSON.parse(before);
  writeFileSync(file, JSON.stringify({ ...meta, security: { status: 'llm-reviewed', risk: 80, lastScan: '2026-01-01' } }));
  const { labels, calls } = await run(home({ security: undefined }), { login: 'owner' });
  writeFileSync(file, before);
  assert.deepEqual([labels, calls], [['staff-review'], 0]);
});
