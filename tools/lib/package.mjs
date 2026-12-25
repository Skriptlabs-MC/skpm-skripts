import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { crc32 } from 'node:zlib';

export const SITE = 'https://sk.efenow.xyz';
export const NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
export const VERSION = /^\d{1,9}(\.\d{1,9}){0,3}$/;
export const LIMITS = {
  'package.json': 64 * 1024,
  'main.sk': 256 * 1024,
  'CHANGELOG.md': 256 * 1024,
  'logo.png': 256 * 1024,
};
const REQUIRED_FILES = ['package.json', 'main.sk'];
const CONSTRAINT = /^(>=)?\d{1,9}(\.\d{1,9}){0,3}$/;
const PLUGIN = /^[A-Za-z0-9_.-]{1,64}$/;
const TAG = /^[a-z0-9][a-z0-9-]{0,29}$/;
/** The form of a GitHub login. */
const LOGIN = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
export const decode = (bytes) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

/** Reads the package files of a folder. `loose` ignores other files, for folders that are an author's own repository. */
export function readPackage(dir, { loose = false } = {}) {
  const pkg = { dir: resolve(dir), files: {}, meta: null, errors: [] };
  if (!lstatSync(pkg.dir, { throwIfNoEntry: false })?.isDirectory()) {
    pkg.errors.push('is not a folder');
    return pkg;
  }
  for (const entry of readdirSync(pkg.dir)) {
    if (!Object.hasOwn(LIMITS, entry)) {
      if (!loose) pkg.errors.push(`${JSON.stringify(entry)} is not allowed, only ${Object.keys(LIMITS).join(', ')}`);
      continue;
    }
    const file = lstatSync(join(pkg.dir, entry));
    if (!file.isFile()) pkg.errors.push(`${entry} must be a regular file`);
    else if (file.size > LIMITS[entry]) pkg.errors.push(`${entry} is larger than ${LIMITS[entry] / 1024} KiB`);
    else pkg.files[entry] = readFileSync(join(pkg.dir, entry));
  }
  for (const file of REQUIRED_FILES) {
    if (!pkg.files[file] && !pkg.errors.some((error) => error.startsWith(file))) pkg.errors.push(`${file} is missing`);
  }
  if (pkg.files['package.json']) {
    try {
      const meta = JSON.parse(decode(pkg.files['package.json']));
      if (isObject(meta)) pkg.meta = meta;
      else pkg.errors.push('package.json must contain an object');
    } catch (error) {
      pkg.errors.push(`package.json is not valid JSON: ${error.message}`);
    }
  }
  return pkg;
}

/** Returns a map from name to package.json content for every folder in <root>/packages. */
export function loadRegistry(root) {
  const folder = join(root, 'packages');
  return new Map(readdirSync(folder).sort().map((name) => [name, readPackage(join(folder, name)).meta ?? {}]));
}

const isText = (max) => (value) => typeof value === 'string' && value.trim() !== '' && value.length <= max
  // Control and direction-changing characters can disguise text on the website and in the console.
  && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value);
const isUrl = (hosts) => (value) => {
  if (!isText(500)(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && (!hosts || hosts.includes(url.hostname));
};
const isUniqueList = (check, max) => (value) => Array.isArray(value) && value.length <= max
  && new Set(value).size === value.length && value.every((item) => check(item));
const matches = (pattern) => (value) => typeof value === 'string' && pattern.test(value);
const isName = matches(NAME);
const isConstraint = matches(CONSTRAINT);

const FIELDS = {
  name: [true, isName, 'must use only letters, digits, "_" and "-", and be at most 64 characters'],
  displayname: [true, isText(60), 'must be text of at most 60 characters'],
  version: [true, matches(VERSION), 'must be numbers such as "1.2.0"'],
  description: [true, isText(2000), 'must be one line of at most 2000 characters'],
  short: [false, isText(120), 'must be one line of at most 120 characters'],
  author: [true, matches(LOGIN), 'must be your GitHub user name'],
  website: [false, isUrl(), 'must be an https URL'],
  media: [false, isObject, 'must be an object'],
  depends: [true, isUniqueList(isName, 50), 'must be a list of package names without duplicates'],
  conflicts: [false, isUniqueList(isName, 50), 'must be a list of package names without duplicates'],
  pluginDepends: [true, (value) => isObject(value) && Object.keys(value).length <= 50
    && Object.entries(value).every(([plugin, version]) => PLUGIN.test(plugin) && isConstraint(version)),
  'must map plugin names to ">=x" or "x"'],
  skript: [true, isConstraint, 'must be ">=x" or "x", for example ">=2.7"'],
  tags: [true, (value) => isUniqueList(matches(TAG), 10)(value) && value.length > 0,
    'must be 1 to 10 different tags of lowercase letters, digits and "-"'],
  minServer: [true, isConstraint, 'must be a version such as "1.20"'],
  license: [true, isText(100), 'must be text of at most 100 characters'],
  security: [false, isObject, 'must be an object (CI writes it, leave it out)'],
};
const MEDIA = {
  logo: [false, isUrl(), 'must be an https URL'],
  youtube: [false, isUrl(['www.youtube.com', 'youtube.com', 'youtu.be']), 'must be an https YouTube URL'],
  screenshots: [false, isUniqueList(isUrl(), 10), 'must be a list of at most 10 https URLs'],
};

function checkFields(object, fields, prefix = '') {
  const errors = Object.keys(object).filter((key) => !Object.hasOwn(fields, key))
    .map((key) => `unknown field ${JSON.stringify(prefix + key)}`);
  for (const [key, [required, check, message]] of Object.entries(fields)) {
    if (!Object.hasOwn(object, key)) {
      if (required) errors.push(`"${prefix}${key}" is missing`);
    } else if (!check(object[key])) errors.push(`"${prefix}${key}" ${message}`);
  }
  return errors;
}

/**
 * Returns the format errors of a package read by readPackage. `registry` maps every known name, including the
 * package itself, to its package.json content.
 */
export function validatePackage(pkg, registry, { folder = true } = {}) {
  const errors = [...pkg.errors];
  const { meta, files } = pkg;
  if (files['main.sk']) {
    try {
      const text = decode(files['main.sk']);
      if (!text.trim()) errors.push('main.sk is empty');
      if (text.includes('\0')) errors.push('main.sk contains a NUL character');
    } catch {
      errors.push('main.sk is not valid UTF-8');
    }
  }
  if (files['logo.png'] && !isPng(files['logo.png'])) errors.push('logo.png is not a valid PNG image');
  if (!meta) return errors;

  errors.push(...checkFields(meta, FIELDS));
  if (isObject(meta.media)) errors.push(...checkFields(meta.media, MEDIA, 'media.'));
  if (isName(meta.name)) {
    if (folder && meta.name !== basename(pkg.dir)) errors.push('"name" must match the folder name');
    // Such names break consumers that use a package name as an object key, or are not valid folders on Windows.
    if (meta.name in {} || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(meta.name)) errors.push('"name" is reserved');
    const twin = [...registry.keys()].find((name) => name !== meta.name && name.toLowerCase() === meta.name.toLowerCase());
    if (twin) errors.push(`"name" differs from the package "${twin}" only in upper and lower case`);
    if (isObject(meta.media) && Object.hasOwn(meta.media, 'logo') && meta.media.logo !== `${SITE}/logos/${meta.name}`) {
      errors.push(`"media.logo" must be "${SITE}/logos/${meta.name}"`);
    }
  }
  const depends = Array.isArray(meta.depends) ? meta.depends.filter(isName) : [];
  const conflicts = Array.isArray(meta.conflicts) ? meta.conflicts.filter(isName) : [];
  for (const [field, names] of [['depends', depends], ['conflicts', conflicts]]) {
    for (const name of names) {
      if (name === meta.name) errors.push(`"${field}" contains the package itself`);
      else if (!registry.has(name)) errors.push(`"${field}" names "${name}", which is not in the registry`);
    }
  }
  for (const name of depends) if (conflicts.includes(name)) errors.push(`"${name}" is in both "depends" and "conflicts"`);
  const cycle = findCycle(meta, registry);
  if (cycle) errors.push(`circular dependency: ${cycle.join(' -> ')}`);
  if (files['CHANGELOG.md']) errors.push(...checkChangelog(files['CHANGELOG.md'], meta.version));
  return errors;
}

function findCycle(meta, registry) {
  const seen = new Set();
  const queue = [[[meta.name], meta.depends]];
  while (queue.length) {
    const [path, depends] = queue.shift();
    for (const name of Array.isArray(depends) ? depends : []) {
      if (name === meta.name && path.length > 1) return [...path, name];
      if (name === meta.name || seen.has(name)) continue;
      seen.add(name);
      queue.push([[...path, name], registry.get(name)?.depends]);
    }
  }
  return null;
}

function checkChangelog(bytes, version) {
  let text;
  try {
    text = decode(bytes);
  } catch {
    return ['CHANGELOG.md is not valid UTF-8'];
  }
  const headings = text.split(/\r?\n/).filter((line) => /^##(?!#)/.test(line));
  const errors = [];
  for (const heading of headings) {
    const [, number, date] = heading.match(/^## (\S+) - (\S+)\s*$/) ?? [];
    if (!VERSION.test(number ?? '') || !DATE.test(date ?? '')) {
      errors.push(`CHANGELOG.md heading ${JSON.stringify(heading.slice(0, 80))} must look like "## 1.2.0 - 2026-12-25"`);
    }
  }
  if (!headings[0]?.startsWith(`## ${version} `)) errors.push(`CHANGELOG.md must start with a section for version ${version}`);
  return errors;
}

/** Checks the whole chunk structure, so that a script or archive behind a PNG signature does not pass as an image. */
export function isPng(bytes) {
  if (bytes.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n') return false;
  let offset = 8;
  let hasData = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13) return false;
      const sizes = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
      if (sizes.some((size) => size < 1 || size > 4096)) return false;
    }
    if (type === 'IDAT') hasData = true;
    if (type === 'IEND') return hasData && length === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}
