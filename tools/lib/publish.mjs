import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { updateChangelog } from './changelog.mjs';
import { githubClient, orNull } from './github.mjs';
import { readPackage, validatePackage } from './package.mjs';
import { REVIEW_RISK, formatFlag, scanScript } from './scan.mjs';

const ref = (branch) => branch.split('/').map(encodeURIComponent).join('/');

/** Validates, scans and uploads one package as a pull request. Returns the URL, or null for a dry run. */
export async function publish(dir, { registry, message, dryRun = false, env = process.env, log = console.log, pause = 2000 }) {
  // The folder may be an author's own repository, so its name and its other files do not matter.
  const pkg = readPackage(dir, { loose: true });
  if (pkg.meta) {
    if (pkg.files['main.sk']) pkg.files['CHANGELOG.md'] = Buffer.from(updateChangelog(pkg, { message }));
    // Only CI may write this field.
    delete pkg.meta.security;
    pkg.files['package.json'] = Buffer.from(`${JSON.stringify(pkg.meta, null, 2)}\n`);
  }
  const { name, version } = pkg.meta ?? {};
  const errors = validatePackage(pkg, new Map([...registry, [name, pkg.meta ?? {}]]), { folder: false });
  if (errors.length) throw new Error(`the package is not valid:\n${errors.map((error) => `- ${error}`).join('\n')}`);

  const { risk, flags } = scanScript(pkg.files['main.sk'].toString());
  log(`Static scan of ${name} ${version}: risk ${risk}`);
  for (const flag of flags) log(`  ${formatFlag(flag)}`);
  if (risk >= REVIEW_RISK) log('  The staff will review this package by hand.');
  if (dryRun) {
    log(`Dry run, nothing was written or sent. The pull request would contain:\n${Object.keys(pkg.files).map((file) => `  packages/${name}/${file}`).join('\n')}`);
    log(`\n${pkg.files['CHANGELOG.md']}`);
    return null;
  }
  if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is not set. See CONTRIBUTING.md for the token that is needed');
  writeFileSync(join(pkg.dir, 'CHANGELOG.md'), pkg.files['CHANGELOG.md']);

  const github = githubClient(env.GITHUB_TOKEN, env.SKPM_GITHUB_API);
  const upstream = env.SKPM_REGISTRY_REPO || 'Skriptlabs-MC/skpm-skripts';
  const target = await github('GET', `/repos/${upstream}`);
  const base = target.default_branch;
  const baseSha = (await github('GET', `/repos/${upstream}/git/ref/heads/${ref(base)}`)).object.sha;
  const baseTree = (await github('GET', `/repos/${upstream}/git/commits/${baseSha}`)).tree.sha;

  const { login } = await github('GET', '/user');
  const canPush = Boolean(target.permissions?.push);
  const published = await orNull(github('GET', `/repos/${upstream}/contents/packages/${name}/package.json?ref=${baseSha}`));
  const old = published && JSON.parse(Buffer.from(published.content, 'base64').toString());
  const owner = old?.author ?? pkg.meta.author;
  if (owner.toLowerCase() !== login.toLowerCase()) {
    const problem = `${name} belongs to the GitHub user ${owner}, but the token belongs to ${login}`;
    if (!canPush) throw new Error(old ? problem : `${problem}. Set "author" to "${login}"`);
    log(`${problem}. The staff will review this.`);
  }
  if (old && compareVersions(version, old.version) <= 0) throw new Error(`version ${old.version} of ${name} is already published. Increase "version" above it`);

  let head = target.full_name;
  if (!canPush) {
    // GitHub returns the existing fork if there is one.
    head = (await github('POST', `/repos/${upstream}/forks`, { default_branch_only: true })).full_name;
    log(`Using the fork ${head}`);
    for (let attempt = 0; !await orNull(github('GET', `/repos/${head}/git/ref/heads/${ref(base)}`)); attempt++) {
      if (attempt === 15) throw new Error(`the fork ${head} is not ready yet or has no branch "${base}". Try again later`);
      await sleep(pause);
    }
    // An old fork may lack the newest commit of the registry, which the new commit is based on.
    await github('POST', `/repos/${head}/merge-upstream`, { branch: base })
      .catch((error) => log(`The fork could not be updated, continuing: ${error.message}`));
  }

  const tree = [];
  for (const [file, bytes] of Object.entries(pkg.files)) {
    const blob = await github('POST', `/repos/${head}/git/blobs`, { content: bytes.toString('base64'), encoding: 'base64' });
    tree.push({ path: `packages/${name}/${file}`, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const newTree = await github('POST', `/repos/${head}/git/trees`, { base_tree: baseTree, tree });
  const title = `${published ? 'Update' : 'Add'} ${name} ${version}`;
  const commit = await github('POST', `/repos/${head}/git/commits`, { message: title, tree: newTree.sha, parents: [baseSha] });
  // One branch per package, which belongs to this tool. A newer upload replaces the older one in the same pull request.
  const branch = `skpm/${name}`;
  if (await orNull(github('GET', `/repos/${head}/git/ref/heads/${ref(branch)}`))) {
    await github('PATCH', `/repos/${head}/git/refs/heads/${ref(branch)}`, { sha: commit.sha, force: true });
  } else await github('POST', `/repos/${head}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });

  const headOwner = head.split('/')[0];
  const section = pkg.files['CHANGELOG.md'].toString().split(/^(?=## )/m).find((part) => part.startsWith(`## ${version} `));
  const body = `${pkg.meta.description}\n\n${section.trim()}\n`;
  const query = new URLSearchParams({ state: 'open', head: `${headOwner}:${branch}`, base });
  const [open] = await github('GET', `/repos/${upstream}/pulls?${query}`);
  const pull = open
    ? await github('PATCH', `/repos/${upstream}/pulls/${open.number}`, { title, body })
    : await github('POST', `/repos/${upstream}/pulls`, { title, body, base, head: `${headOwner}:${branch}`, maintainer_can_modify: true });
  log(`${open ? 'Updated' : 'Opened'} ${pull.html_url}`);
  return pull.html_url;
}

function compareVersions(a, b) {
  const [left, right] = [a, b].map((version) => String(version).split('.').map(Number));
  for (let i = 0; i < 4; i++) {
    const order = (left[i] ?? 0) - (right[i] ?? 0);
    if (order) return order;
  }
  return 0;
}
