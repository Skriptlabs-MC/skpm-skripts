import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SITE, isObject, loadRegistry, readPackage, validatePackage } from './package.mjs';
import { moderate } from './moderate.mjs';
import { scanScript } from './scan.mjs';

const HASHED = ['main.sk', 'package.json'];
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const paths = (root) => ({ index: join(root, 'index.json'), signature: join(root, 'index.json.sig') });

function readIndex(root) {
  const file = paths(root).index;
  const index = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!isObject(index)) throw new Error('index.json must contain an object');
  return index;
}

/**
 * Returns the `security` field that CI last wrote. The index proves which package.json that was: the current one, or, if
 * a merge replaced it since then, an older one in the Git history. Anything else may come from the author.
 */
function recordedSecurity(root, name, bytes, hash) {
  if (!hash) return undefined;
  const read = (candidate) => (sha256(candidate) === hash ? JSON.parse(candidate).security : undefined);
  if (sha256(bytes) === hash) return read(bytes);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  const file = `packages/${name}/package.json`;
  try {
    for (const commit of git('log', '--format=%H', '--max-count=200', '--', file).toString().split('\n').filter(Boolean)) {
      const security = read(git('show', `${commit}:./${file}`));
      if (security) return security;
    }
  } catch {
    // No Git history, or a commit that deleted the file. The package is then treated as new.
  }
  return undefined;
}

/** Rescans every package and writes the `security` field where the result changed. */
async function writeSecurity(root, packages, index, { env, today, log, review }) {
  let limited = false;
  for (const [name, pkg] of packages) {
    const hashes = Object.hasOwn(index, name) && isObject(index[name].sha256) ? index[name].sha256 : {};
    const before = recordedSecurity(root, name, pkg.files['package.json'], hashes['package.json']);
    const sameScript = isObject(before) && hashes['main.sk'] === sha256(pkg.files['main.sk']);
    const { risk: staticRisk } = scanScript(pkg.files['main.sk'].toString());
    let security = { status: 'static-scan', risk: staticRisk, lastScan: today };
    if (sameScript && (before.status === 'llm-reviewed' || !review)) {
      security.status = before.status;
      if (before.status === 'llm-reviewed') security.risk = Math.max(before.risk, staticRisk);
    } else if (env.OPENROUTER_API_KEY && !limited) {
      const result = await moderate(pkg, { env });
      if (result.llm === 'used') security = { status: 'llm-reviewed', risk: result.risk, lastScan: today };
      // The package is already merged, so record what is known. "index --security --review" tries again.
      else log(`${name}: ${result.summary}`);
      limited = Boolean(result.limited);
    }
    if (sameScript && before.status === security.status && before.risk === security.risk) security = before;
    if (isDeepStrictEqual(pkg.meta.security, security)) continue;
    pkg.meta.security = security;
    pkg.files['package.json'] = Buffer.from(json(pkg.meta));
    writeFileSync(join(pkg.dir, 'package.json'), pkg.files['package.json']);
    log(`${name}: ${security.status}, risk ${security.risk}`);
  }
}

/**
 * Regenerates index.json, and index.json.sig when a key is set. `security` rescans the packages first, with an LLM
 * review for changed scripts. `review` extends that to unchanged scripts that never had one.
 */
export async function writeIndex(root, { security = false, review = false, env = process.env, today = new Date().toISOString().slice(0, 10), log = console.log } = {}) {
  const registry = loadRegistry(root);
  const packages = new Map([...registry.keys()].map((name) => [name, readPackage(join(root, 'packages', name))]));
  const errors = [...packages].flatMap(([name, pkg]) => validatePackage(pkg, registry).map((error) => `${name}: ${error}`));
  if (errors.length) throw new Error(`the index was not written:\n${errors.join('\n')}`);

  // This changes package.json files, so it must happen before they are hashed.
  if (security) await writeSecurity(root, packages, readIndex(root), { env, today, log, review });
  const index = Object.fromEntries([...packages].map(([name, { meta, files }]) => [name, {
    version: meta.version,
    name: meta.displayname,
    short: meta.short ?? shorten(meta.description),
    logo: `${SITE}/logos/${name}`,
    tags: meta.tags,
    url: `/packages/${name}`,
    author: meta.author,
    depends: meta.depends,
    sha256: Object.fromEntries(HASHED.map((file) => [file, sha256(files[file])])),
  }]));
  const bytes = Buffer.from(json(index));
  const file = paths(root);
  writeFileSync(file.index, bytes);
  if (env.SKPM_SIGNING_KEY) {
    const key = createPrivateKey(env.SKPM_SIGNING_KEY);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('SKPM_SIGNING_KEY must be an Ed25519 key');
    writeFileSync(file.signature, `${sign(null, bytes, key).toString('base64')}\n`);
    log('Wrote index.json and index.json.sig');
  } else if (existsSync(file.signature) && !(env.SKPM_PUBLIC_KEY && isSigned(root, env.SKPM_PUBLIC_KEY))) {
    rmSync(file.signature);
    log('Wrote index.json. Removed index.json.sig, because SKPM_SIGNING_KEY is not set and the signature may be wrong');
  } else log('Wrote index.json without a new signature, because SKPM_SIGNING_KEY is not set');
}

const shorten = (text) => (text.length <= 120 ? text : `${text.slice(0, 117).trimEnd()}...`);

function isSigned(root, publicKey) {
  const { index, signature } = paths(root);
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the public key must be an Ed25519 key');
  return verify(null, readFileSync(index), key, Buffer.from(readFileSync(signature, 'utf8'), 'base64'));
}

/** Returns the differences between index.json and the package files, and signature problems when a key is given. */
export function verifyIndex(root, publicKey) {
  const index = readIndex(root);
  const names = [...loadRegistry(root).keys()];
  const errors = names.filter((name) => !Object.hasOwn(index, name)).map((name) => `${name}: missing in index.json`);
  for (const [name, entry] of Object.entries(index)) {
    if (!names.includes(name)) {
      errors.push(`${name}: in index.json, but packages/${name} does not exist`);
      continue;
    }
    const { files } = readPackage(join(root, 'packages', name));
    for (const file of HASHED) {
      if (!files[file] || entry?.sha256?.[file] !== sha256(files[file])) errors.push(`${name}: the hash of ${file} does not match`);
    }
  }
  if (publicKey) {
    if (!existsSync(paths(root).signature)) errors.push('index.json.sig is missing');
    else if (!isSigned(root, publicKey)) errors.push('index.json.sig does not match index.json and the public key');
  }
  return errors;
}

/** Writes a new private key to a file outside of any Git repository and returns the public key. */
export function generateKey(file) {
  const target = resolve(file);
  for (let dir = realpathSync(dirname(target)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) throw new Error(`${target} is inside the Git repository ${dir}. Choose a place outside`);
    if (dir === dirname(dir)) break;
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(target, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}
