import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { writeIndex } from '../tools/lib/registry.mjs';

export const ROOT = resolve(import.meta.dirname, '..');
export const tempDir = () => mkdtempSync(join(tmpdir(), 'skpm-test-'));
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const META = {
  name: 'demo', displayname: 'Demo', version: '1.0.0', description: 'A demo.', author: 'someone',
  depends: [], pluginDepends: {}, skript: '>=2.7', tags: ['utility'], minServer: '1.20', license: 'MIT',
};
export const SCRIPT = 'command /demo:\n    trigger:\n        send "&aHi %player%" to player\n';

export function writePackage(dir, meta = {}, script = SCRIPT) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...META, ...meta }, null, 2));
  writeFileSync(join(dir, 'main.sk'), script);
  return dir;
}

/**
 * A small registry with its own copy of the tools, so that no test depends on the live packages. Otherwise a pull
 * request that adds or changes a package would fail.
 */
export async function makeRegistry() {
  const root = tempDir();
  cpSync(join(ROOT, 'tools'), join(root, 'tools'), { recursive: true });
  for (const name of ['homesystem', 'warpsystem']) {
    writePackage(join(root, 'packages', name), { name, author: 'owner' }, readFileSync(join(ROOT, 'test/fixtures', `${name}.sk`)));
  }
  await writeIndex(root, { security: true, env: {}, today: '2026-01-01', log: () => {} });
  return root;
}

export function png() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 0]))), chunk('IEND', Buffer.alloc(0))]);
}

/** Starts a server that answers with handler(method, path, body, request) -> [status, json]. Records every request. */
export async function serve(handler) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const part of request) text += part;
    const body = text ? JSON.parse(text) : undefined;
    requests.push({ method: request.method, path: request.url, body, headers: request.headers });
    const [status, data] = await handler(request.method, request.url, body) ?? [404, { message: 'Not Found' }];
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(typeof data === 'string' ? data : JSON.stringify(data ?? {}));
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

/** An OpenRouter answer. */
export const llmAnswer = (content, extra = {}) => [200, {
  model: 'z-ai/glm-5.3:free',
  choices: [{ finish_reason: 'stop', message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }],
  ...extra,
}];
