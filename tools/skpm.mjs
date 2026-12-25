#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { updateChangelog } from './lib/changelog.mjs';
import { moderate } from './lib/moderate.mjs';
import { NAME, SITE, loadRegistry, readPackage, validatePackage } from './lib/package.mjs';
import { publish } from './lib/publish.mjs';
import { generateKey, verifyIndex, writeIndex } from './lib/registry.mjs';
import { REVIEW_RISK, formatFlag, scanScript } from './lib/scan.mjs';

const USAGE = `Usage: skpm <command>

  init <name>                         create a package folder from a template
  validate [folder...]                check the format of packages
  scan [folder...]                    look for unsafe code, without the network
  moderate <folder>                   static scan plus LLM review (needs OPENROUTER_API_KEY)
  changelog <folder> [--message ...]  add a CHANGELOG.md section for the current version
  publish <folder> [--message ...] [--dry-run]
                                      upload a package as a pull request (needs GITHUB_TOKEN)

For maintainers of a registry:
  index [--security [--review]]       regenerate index.json, sign it if SKPM_SIGNING_KEY is set
  verify [--public-key <key>]         check the hashes, and the signature if a key is given
  keygen <file>                       create a signing key outside of the repository

Without a folder, validate and scan use the current folder if it is a package, else every package of the registry.
With --changed <commit> they use the packages that changed since that commit.`;

/** The registry around the current folder, or else the copy that this tool came with. */
function findRoot() {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'packages')) && existsSync(join(dir, 'index.json'))) return dir;
    if (dir === dirname(dir)) return resolve(dirname(fileURLToPath(import.meta.url)), '..');
  }
}

function selectFolders(folders, changed) {
  const root = findRoot();
  if (changed !== undefined) {
    if (!/^[\w./^~-]+$/.test(changed) || changed.startsWith('-')) throw new Error('--changed needs a commit');
    const files = execFileSync('git', ['-C', root, 'diff', '--name-only', '--relative', '-z', changed, '--', 'packages'], { encoding: 'utf8' });
    return [...new Set(files.split('\0').filter(Boolean).map((file) => file.split('/')[1]))]
      .map((name) => join(root, 'packages', name)).filter((dir) => existsSync(dir));
  }
  if (folders.length) return folders;
  if (existsSync('package.json') && existsSync('main.sk')) return ['.'];
  return readdirSync(join(root, 'packages')).map((name) => join(root, 'packages', name));
}

function readScript(dir) {
  const pkg = readPackage(dir, { loose: true });
  if (!pkg.files['main.sk']) throw new Error(`${dir}: ${pkg.errors.join(', ')}`);
  return pkg;
}

function only(args, what) {
  if (args.length !== 1) throw new Error(`this command needs exactly one ${what}\n\n${USAGE}`);
  return args[0];
}

const commands = {
  init(args) {
    const name = only(args, 'name');
    if (!NAME.test(name)) throw new Error('a name uses only letters, digits, "_" and "-"');
    const packages = resolve('packages');
    const dir = existsSync(packages) && existsSync('index.json') ? join(packages, name) : resolve(name);
    if (existsSync(dir)) throw new Error(`${dir} already exists`);
    mkdirSync(dir);
    const meta = {
      name,
      displayname: name,
      version: '1.0.0',
      description: 'Describe what the package does and which commands it adds.',
      short: 'One line for the package list',
      author: 'your-github-name',
      website: `${SITE}/${name}`,
      media: { logo: `${SITE}/logos/${name}` },
      depends: [],
      conflicts: [],
      pluginDepends: {},
      skript: '>=2.7',
      tags: ['utility'],
      minServer: '1.20',
      license: 'MIT',
    };
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(meta, null, 2)}\n`);
    writeFileSync(join(dir, 'main.sk'), `command /${name.toLowerCase()}:\n    description: Say hello.\n    trigger:\n        send "&aHello, %player%!" to player\n`);
    console.log(`Created ${dir}. Edit package.json and main.sk, then run: skpm publish ${dir}`);
  },

  validate(args, { changed }) {
    const packages = selectFolders(args, changed).map((dir) => readPackage(dir));
    const registry = loadRegistry(findRoot());
    for (const { meta } of packages) if (typeof meta?.name === 'string') registry.set(meta.name, meta);
    let failed = 0;
    for (const pkg of packages) {
      const errors = validatePackage(pkg, registry);
      if (errors.length) failed++;
      console.log(errors.length ? `${pkg.dir}:\n${errors.map((error) => `  - ${error}`).join('\n')}` : `${pkg.dir}: ok`);
    }
    console.log(`${packages.length} checked, ${failed} with errors`);
    return failed ? 1 : 0;
  },

  scan(args, { changed, json }) {
    const results = selectFolders(args, changed).map((dir) => ({ dir, ...scanScript(readScript(dir).files['main.sk'].toString()) }));
    if (json) console.log(JSON.stringify(results, null, 2));
    else for (const { dir, risk, flags } of results) {
      console.log([`${dir}: risk ${risk}${risk >= REVIEW_RISK ? ', needs a staff review' : ''}`, ...flags.map((flag) => `  ${formatFlag(flag)}`)].join('\n'));
    }
  },

  async moderate(args) {
    const { risk, flags, summary, llm, model } = await moderate(readScript(only(args, 'folder')));
    console.log(JSON.stringify({ risk, flags, summary, llm, model, result: risk >= REVIEW_RISK ? 'staff-review' : 'auto-pass' }, null, 2));
    if (llm !== 'used') console.error(summary);
  },

  changelog(args, { message }) {
    const pkg = readPackage(only(args, 'folder'), { loose: true });
    if (typeof pkg.meta?.version !== 'string') throw new Error(`package.json with a version is needed: ${pkg.errors.join(', ')}`);
    const text = updateChangelog(pkg, { message });
    writeFileSync(join(pkg.dir, 'CHANGELOG.md'), text);
    console.log(text);
  },

  index: (args, { security, review }) => writeIndex(findRoot(), { security, review }),

  verify(args, options) {
    const key = options['public-key'] ?? process.env.SKPM_PUBLIC_KEY;
    const errors = verifyIndex(findRoot(), key);
    console.log(errors.length ? errors.join('\n') : `All hashes match. ${key ? 'The signature is valid.' : 'The signature was not checked, because no public key was given.'}`);
    return errors.length ? 1 : 0;
  },

  keygen(args) {
    const file = only(args, 'file');
    const publicKey = generateKey(file);
    console.log(`Private key: ${resolve(file)} (keep it secret, it is the value of SKPM_SIGNING_KEY)\nPublic key: ${publicKey}`);
  },

  publish: async (args, options) => {
    await publish(only(args, 'folder'), { registry: loadRegistry(findRoot()), message: options.message, dryRun: options['dry-run'] });
  },
};

try {
  const { values, positionals: [command, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      message: { type: 'string', short: 'm' },
      changed: { type: 'string' },
      json: { type: 'boolean' },
      security: { type: 'boolean' },
      review: { type: 'boolean' },
      'public-key': { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !command) console.log(USAGE);
  else if (!Object.hasOwn(commands, command)) throw new Error(`unknown command "${command}"\n\n${USAGE}`);
  else process.exitCode = (await commands[command](args, values)) || 0;
} catch (error) {
  console.error(`skpm: ${error.message}`);
  process.exitCode = 1;
}
