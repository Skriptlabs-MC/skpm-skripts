import { execFileSync } from 'node:child_process';
import { decode } from './package.mjs';

/** Commits with this subject are made by CI and say nothing about a package. */
const CI_COMMIT = /^Update index and scan results/;

/** Returns the subjects of the commits since the one that set the previous version, or [] without a Git history. */
function commitSubjects(dir, version) {
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 });
  try {
    let previous;
    let since;
    for (const commit of git('log', '--format=%H', '--', 'package.json').split('\n').filter(Boolean)) {
      let found;
      try {
        found = JSON.parse(git('show', `${commit}:./package.json`)).version;
      } catch {
        break; // The file was deleted or broken in this commit, so older versions are a different history.
      }
      if (previous === undefined && found !== version) previous = found;
      if (previous !== undefined && found !== previous) break;
      if (previous !== undefined) since = commit;
    }
    return git('log', '--no-merges', '--format=%s', ...(since ? [`${since}..HEAD`] : []), '--', '.')
      .split('\n').filter((subject) => subject && !CI_COMMIT.test(subject));
  } catch {
    return [];
  }
}

/**
 * Returns the CHANGELOG.md text with a section for the current version. An existing section is kept as it is, and
 * `message` adds to it.
 */
export function updateChangelog(pkg, { message, today = new Date().toISOString().slice(0, 10) } = {}) {
  const { version } = pkg.meta;
  const current = pkg.files['CHANGELOG.md'] ? decode(pkg.files['CHANGELOG.md']).replace(/\r\n/g, '\n') : '';
  const toBullets = (lines) => [...new Set(lines.map((line) => line.replace(/\p{Cc}+/gu, ' ').replace(/^\s*[-*]\s+/, '').trim().slice(0, 300)).filter(Boolean))]
    .map((line) => `- ${line}`);
  const written = toBullets((message ?? '').split('\n'));
  const lines = current.split('\n');
  const heading = lines.findIndex((line) => line.startsWith(`## ${version} `));
  if (heading >= 0) {
    const next = lines.findIndex((line, index) => index > heading && line.startsWith('## '));
    const section = lines.slice(heading + 1, next < 0 ? undefined : next);
    const added = written.filter((bullet) => !section.includes(bullet));
    const lastBullet = section.findLastIndex((line) => line.trim() !== '');
    lines.splice(heading + 2 + lastBullet, 0, ...added);
    return lines.join('\n');
  }
  const bullets = written.length ? written : toBullets(commitSubjects(pkg.dir, version));
  if (!bullets.length) bullets.push(current.trim() ? `- Version ${version}` : '- First release');
  const section = `## ${version} - ${today}\n${bullets.join('\n')}\n`;
  const first = lines.findIndex((line) => line.startsWith('## '));
  if (first < 0) return `${current.trim() ? `${current.trimEnd()}\n\n` : ''}${section}`;
  return [...lines.slice(0, first), section, ...lines.slice(first)].join('\n');
}
