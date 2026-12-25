/**
 * Moderates every open pull request that has no result for its newest commit. The workflow has a token that can write and
 * an API key, so it runs only code of the default branch. Files of a pull request are read through the API as data. They
 * are never checked out or run. The pull requests come from the API and not from the event that started the workflow,
 * because the author of a pull request controls whether and how the Checks workflow runs.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { githubClient, orNull } from './lib/github.mjs';
import { moderate, parseAnswer, reviewKey } from './lib/moderate.mjs';
import { LIMITS, NAME, loadRegistry, readPackage, validatePackage } from './lib/package.mjs';
import { REVIEW_RISK } from './lib/scan.mjs';

const { env } = process;
const root = resolve(import.meta.dirname, '..');
const repo = `/repos/${env.GITHUB_REPOSITORY}`;
const github = githubClient(env.GITHUB_TOKEN, env.GITHUB_API_URL);
const PASS = 'auto-pass';
const REVIEW = 'staff-review';
const MARKER = '<!-- skpm-moderation ';
const MAX_PACKAGES = 5;
let limited = false;

/** Untrusted text goes into inline code, where GitHub renders no links, images, HTML or mentions. */
const quote = (text, max = 300) => `\`${String(text).replace(/[`\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, max) || '-'}\``;

async function getPages(path, limit) {
  const items = [];
  for (let page = 1; items.length < limit; page++) {
    const batch = await github('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

const removeLabel = (pull, label) => orNull(github('DELETE', `${repo}/issues/${pull.number}/labels/${label}`));

async function setLabel(pull, label) {
  await removeLabel(pull, label === PASS ? REVIEW : PASS);
  await github('POST', `${repo}/issues/${pull.number}/labels`, { labels: [label] });
}

/** Creates the labels on the first run. */
async function createLabels() {
  const labels = [[PASS, '0e8a16', 'Moderation: risk 0-49'], [REVIEW, 'd93f0b', 'Moderation: a person must review this']];
  for (const [name, color, description] of labels) {
    if (!await orNull(github('GET', `${repo}/labels/${name}`))) await github('POST', `${repo}/labels`, { name, color, description });
  }
}

/** Copies one package folder of the pull request to `dir`. Returns the problems that prevent that. */
async function download(entries, name, dir) {
  const problems = [];
  mkdirSync(join(dir, name));
  for (const { path, mode, type, size, sha } of entries) {
    if (!Object.hasOwn(LIMITS, path)) problems.push(`packages/${name} contains the file or folder ${path}, which is not allowed`);
    // The mode tells symbolic links (120000) and submodules (160000) from files.
    else if (type !== 'blob' || mode !== '100644') problems.push(`packages/${name}/${path} is not an ordinary file (mode ${mode})`);
    else if (size > LIMITS[path]) problems.push(`packages/${name}/${path} is too large`);
    else {
      const blob = await github('GET', `${repo}/git/blobs/${sha}`);
      writeFileSync(join(dir, name, path), Buffer.from(blob.content, 'base64'));
    }
  }
  return problems;
}

async function review(pull, dir, previous) {
  const problems = [];
  const files = await getPages(`${repo}/pulls/${pull.number}/files`, 3000);
  if (files.length < pull.changed_files) problems.push('the pull request changes more files than can be listed');
  const names = new Set();
  for (const file of files) {
    for (const path of [file.filename, file.previous_filename].filter(Boolean)) {
      const [, name, rest] = path.match(/^packages\/([^/]+)\/([^/]+)$/) ?? [];
      if (NAME.test(name ?? '') && Object.hasOwn(LIMITS, rest)) names.add(name);
      else problems.push(`${path} is outside of the files that a package may have`);
    }
    if (file.status === 'removed' || file.status === 'renamed') problems.push(`${file.previous_filename ?? file.filename} is ${file.status}`);
  }

  const { tree } = await github('GET', `${repo}/git/commits/${pull.head.sha}`);
  const list = async (sha) => (await github('GET', `${repo}/git/trees/${sha}`)).tree;
  const folder = (entries, name) => entries.find((entry) => entry.path === name && entry.type === 'tree');
  const top = folder(await list(tree.sha), 'packages');
  const folders = top ? await list(top.sha) : [];
  const registry = loadRegistry(root);
  const published = new Map(registry);
  const packages = [];
  for (const name of names) {
    const entry = folder(folders, name);
    if (!entry) {
      problems.push(`packages/${name} does not exist after this change`);
      continue;
    }
    const found = await download(await list(entry.sha), name, dir);
    const pkg = readPackage(join(dir, name));
    if (pkg.meta) registry.set(name, pkg.meta);
    packages.push({ name, pkg, found });
  }

  const results = [];
  for (const { name, pkg, found } of packages) {
    const errors = [...found, ...validatePackage(pkg, registry)];
    const old = published.get(name);
    const owner = old?.author ?? pkg.meta?.author;
    if (String(owner).toLowerCase() !== pull.user.login.toLowerCase()) {
      problems.push(`${name} belongs to ${owner}, but ${pull.user.login} opened the pull request`);
    }
    if (pkg.meta && Object.hasOwn(pkg.meta, 'security') && !isDeepStrictEqual(pkg.meta.security, old?.security)) {
      problems.push(`${name} has its own "security" field, which only CI may write`);
    }
    if (old && pkg.meta && old.author !== pkg.meta.author) problems.push(`the author of ${name} changes from ${old.author} to ${pkg.meta.author}`);
    if (!pkg.files['main.sk'] || errors.length) {
      results.push({ name, old, errors, risk: REVIEW_RISK, flags: [], summary: 'Not reviewed, because the package has errors.' });
      continue;
    }
    const key = reviewKey(pkg);
    const oldScript = old && readPackage(join(root, 'packages', name)).files['main.sk'];
    const result = await moderate(pkg, {
      env,
      published: oldScript?.equals(pkg.files['main.sk']) ? old.security ?? {} : undefined,
      known: previous.find((item) => item.key === key)?.answer,
      skip: limited ? 'the LLM service refused an earlier request of this run'
        : packages.length > MAX_PACKAGES ? `the pull request changes more than ${MAX_PACKAGES} packages` : undefined,
    });
    limited ||= Boolean(result.limited);
    results.push({ name, old, errors, key, ...result });
  }
  return { problems, results };
}

const LLM_STATUS = {
  used: (result) => `LLM review by ${quote(result.model)}`,
  unchanged: () => 'No new LLM review, the script did not change',
  skipped: () => '**No LLM review took place**, only the static scan',
  failed: () => '**No LLM review took place**, only the static scan',
};

function describe(pull, { problems, results }, risk) {
  const lines = [`## Moderation: ${risk >= REVIEW_RISK ? 'staff review' : 'automatic pass'} (risk ${risk})`, `Commit ${pull.head.sha}, opened by ${quote(pull.user.login)}`];
  if (problems.length) {
    lines.push('', 'A person must look at this pull request:', ...problems.slice(0, 20).map((problem) => `- ${quote(problem)}`));
    if (problems.length > 20) lines.push(`- and ${problems.length - 20} more`);
  }
  for (const { name, old, errors, flags, summary, ...result } of results) {
    lines.push('', `### ${name}: risk ${result.risk}`);
    lines.push(old ? `Changes an existing package by ${quote(old.author, 100)}.` : 'New package.');
    if (LLM_STATUS[result.llm]) lines.push(`${LLM_STATUS[result.llm](result)}. Static risk: ${result.staticRisk}.`);
    lines.push('', quote(summary, 1000), '');
    lines.push(...[...errors, ...flags].slice(0, 30).map((flag) => `- ${quote(flag)}`));
    if (errors.length + flags.length > 30) lines.push(`- and ${errors.length + flags.length - 30} more`);
  }
  lines.push('', 'Risk 0-49 passes, 50-100 needs a staff review. Nothing is merged automatically. This result is only for the commit above, so merge with:',
    '```', `gh pr merge ${pull.number} --match-head-commit ${pull.head.sha}`, '```');
  return lines.join('\n');
}

async function findComment(pull) {
  const comments = await getPages(`${repo}/issues/${pull.number}/comments`, 1000);
  // Anyone can post the marker, so the author counts too.
  return comments.find((comment) => comment.user?.login === 'github-actions[bot]' && comment.body.startsWith(MARKER));
}

/** Reads what an earlier run stored in its comment: the commit, and the LLM answers, so that nothing is sent twice. */
function readState(comment) {
  try {
    const { sha, answers } = JSON.parse(Buffer.from(comment.body.slice(MARKER.length).split(' ')[0], 'base64').toString());
    return { sha, answers: answers.map(({ key, answer }) => ({ key, answer: { ...parseAnswer(JSON.stringify(answer)), model: answer.model } }))
      .filter(({ answer }) => Number.isInteger(answer.risk)) };
  } catch {
    return { answers: [] };
  }
}

async function run(pull, comment, state) {
  const dir = mkdtempSync(join(tmpdir(), 'skpm-'));
  const failures = [];
  let outcome;
  try {
    outcome = await review(pull, dir, state.answers);
  } catch (error) {
    failures.push(error);
    outcome = { problems: [`the moderation failed: ${error.message}`], results: [] };
  } finally {
    rmSync(dir, { recursive: true });
  }
  if ((await github('GET', `${repo}/pulls/${pull.number}`)).head.sha !== pull.head.sha) {
    console.log(`#${pull.number}: changed during the review, the next run takes care of it`);
    return;
  }
  if (!outcome.results.length && !outcome.problems.length) outcome.problems.push('the pull request changes no package');
  const risk = Math.max(outcome.problems.length ? REVIEW_RISK : 0, ...outcome.results.map((result) => result.risk));
  await setLabel(pull, risk >= REVIEW_RISK ? REVIEW : PASS).catch((error) => failures.push(error));
  // Without a commit in the stored state, the next run tries again.
  const store = { sha: failures.length ? undefined : pull.head.sha, answers: outcome.results.filter((result) => result.answer).map(({ key, answer }) => ({ key, answer })) };
  const body = `${MARKER}${Buffer.from(JSON.stringify(store)).toString('base64')} -->\n${describe(pull, outcome, risk)}`;
  if (comment) await github('PATCH', `${repo}/issues/comments/${comment.id}`, { body });
  else await github('POST', `${repo}/issues/${pull.number}/comments`, { body });
  console.log(`#${pull.number}: risk ${risk}`);
  if (failures.length) throw failures[0];
}

function fail(error) {
  console.error(error.message);
  process.exitCode = 1;
}

/** One pull request that fails must not keep the others from their review. */
async function forEach(items, action) {
  for (const item of items) await action(item).catch(fail);
}

const forced = env.PULL_REQUEST;
if (forced && !/^\d+$/.test(forced)) throw new Error('PULL_REQUEST must be a number');
await createLabels().catch(fail);
const waiting = [];
await forEach(await getPages(`${repo}/pulls?state=open&base=main`, 1000), async ({ number }) => {
  if (forced && number !== Number(forced)) return;
  // The list lacks the number of changed files.
  const pull = await github('GET', `${repo}/pulls/${number}`);
  const comment = await findComment(pull);
  const state = comment ? readState(comment) : { answers: [] };
  if (state.sha === pull.head.sha && !forced) return;
  waiting.push({ pull, comment, state });
  // An old result says nothing about the new commit. This comes first, because the reviews can take long.
  await removeLabel(pull, PASS);
});
await forEach(waiting, ({ pull, comment, state }) => run(pull, comment, state));
