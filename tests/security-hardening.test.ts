import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createApp, isLoopbackBindHost, resolveBindHost, ROOT, runAutomation } from '../src/server/index.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import { NovelAIError, generateImage } from '../src/server/novelai.js';
import { evaluateCbs, parseRisuPresetFile } from '../src/server/risup.js';
import { applyUpdateZipBuffer } from '../src/server/updater.js';
import { loadHexToken, redactSecrets, sameSecret } from '../src/server/security.js';
import { readSafeZip } from '../src/server/zip-safety.js';
import { DEFAULT_SETTINGS, type Asset } from '../src/shared/types.js';

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface RawZipEntry {
  name: string;
  data: Buffer;
  method?: number;
  attr?: number;
  versionMadeBy?: number;
  claimedSize?: number;
  compressedOverride?: Buffer;
}

function buildRawZip(entries: RawZipEntry[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 8;
    const compressed = entry.compressedOverride ?? (method === 0 ? entry.data : deflateRawSync(entry.data));
    const size = entry.claimedSize ?? entry.data.length;
    const crc = crc32(entry.data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x800, 6);
    head.writeUInt16LE(method, 8);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(compressed.length, 18);
    head.writeUInt32LE(size, 22);
    head.writeUInt16LE(name.length, 26);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(entry.versionMadeBy ?? 0x314, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(size, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(entry.attr ?? 0, 38);
    cd.writeUInt32LE(offset, 42);

    local.push(head, name, compressed);
    central.push(cd, name);
    offset += head.length + name.length + compressed.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cdBuf, end]);
}

function buildOverlappingZip(nameA: string, nameB: string, data: Buffer): Buffer {
  const nameBufA = Buffer.from(nameA, 'utf8');
  const nameBufB = Buffer.from(nameB, 'utf8');
  const compressed = deflateRawSync(data);
  const crc = crc32(data);

  const headA = Buffer.alloc(30);
  headA.writeUInt32LE(0x04034b50, 0);
  headA.writeUInt16LE(20, 4);
  headA.writeUInt16LE(0x800, 6);
  headA.writeUInt16LE(8, 8);
  headA.writeUInt32LE(crc, 14);
  headA.writeUInt32LE(compressed.length, 18);
  headA.writeUInt32LE(data.length, 22);
  headA.writeUInt16LE(nameBufA.length, 26);

  // Place entry B header inside entry A's compressed payload/local range (offset 30)
  const localOffsetB = headA.length + nameBufA.length;
  const cdOffset = localOffsetB + compressed.length;

  // Point both central entries cleanly to valid matching local headers? No, overlap local entry A's payload with entry B's local header
  const cdA = Buffer.alloc(46);
  cdA.writeUInt32LE(0x02014b50, 0);
  cdA.writeUInt16LE(0x314, 4);
  cdA.writeUInt16LE(20, 6);
  cdA.writeUInt16LE(0x800, 8);
  cdA.writeUInt16LE(8, 10);
  cdA.writeUInt32LE(crc, 16);
  cdA.writeUInt32LE(compressed.length, 20);
  cdA.writeUInt32LE(data.length, 24);
  cdA.writeUInt16LE(nameBufA.length, 28);
  cdA.writeUInt32LE(0, 42);

  // Entry B points to offset 0 (same local range) when names match, OR place another local header at offset 0?
  // Wait: name check requires local header's name to match rawName; pointing both CDs at offset 0 with the same rawName fails duplicate check,
  // whereas overlapping entry A's dataEnd (local + 30 + len + compressed) past entry B's localStart triggers overlap!
  // Construct entry B at offset = headA.length (inside A's local area before compressed ends) with matching local header at offset = headA.length + nameBufA.length - 1?
  // Actually simpler: make A stored with compressed=data.length and embed B's complete local header + compressed payload INSIDE A's stored payload!
  const innerLocal = Buffer.alloc(30);
  innerLocal.writeUInt32LE(0x04034b50, 0);
  innerLocal.writeUInt16LE(20, 4);
  innerLocal.writeUInt16LE(0x800, 6);
  innerLocal.writeUInt16LE(0, 8);
  innerLocal.writeUInt32LE(crc32(Buffer.from('b')), 14);
  innerLocal.writeUInt32LE(1, 18);
  innerLocal.writeUInt32LE(1, 22);
  innerLocal.writeUInt16LE(nameBufB.length, 26);
  const embeddedB = Buffer.concat([innerLocal, nameBufB, Buffer.from('b')]);

  const outerHead = Buffer.alloc(30);
  outerHead.writeUInt32LE(0x04034b50, 0);
  outerHead.writeUInt16LE(20, 4);
  outerHead.writeUInt16LE(0x800, 6);
  outerHead.writeUInt16LE(0, 8);
  outerHead.writeUInt32LE(crc32(embeddedB), 14);
  outerHead.writeUInt32LE(embeddedB.length, 18);
  outerHead.writeUInt32LE(embeddedB.length, 22);
  outerHead.writeUInt16LE(nameBufA.length, 26);

  const cdOuter = Buffer.alloc(46);
  cdOuter.writeUInt32LE(0x02014b50, 0);
  cdOuter.writeUInt16LE(0x314, 4);
  cdOuter.writeUInt16LE(20, 6);
  cdOuter.writeUInt16LE(0x800, 8);
  cdOuter.writeUInt16LE(0, 10);
  cdOuter.writeUInt32LE(crc32(embeddedB), 16);
  cdOuter.writeUInt32LE(embeddedB.length, 20);
  cdOuter.writeUInt32LE(embeddedB.length, 24);
  cdOuter.writeUInt16LE(nameBufA.length, 28);
  cdOuter.writeUInt32LE(0, 42);

  const offsetB = outerHead.length + nameBufA.length;
  const cdInner = Buffer.alloc(46);
  cdInner.writeUInt32LE(0x02014b50, 0);
  cdInner.writeUInt16LE(0x314, 4);
  cdInner.writeUInt16LE(20, 6);
  cdInner.writeUInt16LE(0x800, 8);
  cdInner.writeUInt16LE(0, 10);
  cdInner.writeUInt32LE(crc32(Buffer.from('b')), 16);
  cdInner.writeUInt32LE(1, 20);
  cdInner.writeUInt32LE(1, 24);
  cdInner.writeUInt16LE(nameBufB.length, 28);
  cdInner.writeUInt32LE(offsetB, 42);

  const cdAll = Buffer.concat([cdOuter, nameBufA, cdInner, nameBufB]);
  const cdStart = outerHead.length + nameBufA.length + embeddedB.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(2, 8);
  end.writeUInt16LE(2, 10);
  end.writeUInt32LE(cdAll.length, 12);
  end.writeUInt32LE(cdStart, 16);
  void cdOffset;
  return Buffer.concat([outerHead, nameBufA, embeddedB, cdAll, end]);
}

async function setupServerFixture(t: TestContext, options: { automationToken?: string; llmAgent?: LlmAgentManager } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-sec-hardening-'));
  const store = new Store(dir, Buffer.alloc(32, 42));
  const studio = new Studio(store, {
    startWorker: false,
    generate: async () => { throw new Error('Provider calls forbidden in security tests'); },
    subscription: async () => { throw new Error('Provider calls forbidden in security tests'); },
  });
  const token = options.automationToken ?? 'a'.repeat(64);
  const app = createApp(studio, { automationToken: token, llmAgent: options.llmAgent });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => { server.close(e => e ? reject(e) : resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { csrfToken } = await (await fetch(`${base}/api/session`)).json() as { csrfToken: string };
  const risu = await (await fetch(`${base}/api/integration/risuai`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrfToken },
    body: '{}',
  })).json() as { url: string };
  return { dir, store, studio, app, base, port, csrfToken, automationToken: token, mcpUrl: risu.url };
}

test('security utilities enforce constant-time non-empty secret checks, hex token files, and secret redaction', async t => {
  assert.equal(sameSecret('', ''), false);
  assert.equal(sameSecret('', 'abc'), false);
  assert.equal(sameSecret('abc', ''), false);
  assert.equal(sameSecret('abc', 'abcd'), false);
  assert.equal(sameSecret('abc', 'abd'), false);
  assert.equal(sameSecret('secret-value-1234', 'secret-value-1234'), true);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-token-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const generated = loadHexToken(dir, 'mcp-token', 'corrupted');
  assert.match(generated, /^[a-f0-9]{64}$/);
  assert.equal(loadHexToken(dir, 'mcp-token', 'corrupted'), generated);

  await writeFile(path.join(dir, 'bad-token'), 'not-hex', 'utf8');
  assert.throws(() => loadHexToken(dir, 'bad-token', 'corrupted'), /corrupted/);
  await writeFile(path.join(dir, 'empty-token'), '   \n', 'utf8');
  assert.throws(() => loadHexToken(dir, 'empty-token', 'corrupted'), /corrupted/);

  const rawSecret = 'sk-test+key/with=special?chars';
  const msg = `upstream failed for ${rawSecret} and url=${encodeURIComponent(rawSecret)}`;
  const redacted = redactSecrets(msg, [rawSecret]);
  assert.equal(redacted.includes(rawSecret), false);
  assert.equal(redacted.includes(encodeURIComponent(rawSecret)), false);
  assert.equal(redacted, 'upstream failed for [REDACTED] and url=[REDACTED]');
});

test('fail closed when mcp-token or http-mcp-token on disk is empty or corrupted', async t => {
  for (const filename of ['mcp-token', 'http-mcp-token']) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-corrupt-tok-'));
    const store = new Store(dir, Buffer.alloc(32, 9));
    const studio = new Studio(store, { startWorker: false });
    t.after(async () => {
      await studio.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    });
    writeFileSync(path.join(dir, filename), '   \n', 'utf8');
    assert.throws(() => createApp(studio), /손상되었습니다/);
    writeFileSync(path.join(dir, filename), 'short-invalid-token', 'utf8');
    assert.throws(() => createApp(studio), /손상되었습니다/);
  }
});

test('HTTP / automation / MCP enforce strict Bearer auth, Host, Origin, Sec-Fetch-Site, and JSON 404 boundaries', async t => {
  const f = await setupServerFixture(t);

  // Strict Bearer token format on /automation/:tool
  for (const auth of [undefined, '', f.automationToken, `Token ${f.automationToken}`, `Bearer  ${f.automationToken}`, 'Bearer wrong']) {
    const res = await fetch(`${f.base}/automation/list_characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth === undefined ? {} : { Authorization: auth }) },
      body: '{}',
    });
    assert.equal(res.status, 403);
  }
  const okAuto = await fetch(`${f.base}/automation/list_characters`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.automationToken}` },
    body: '{}',
  });
  assert.equal(okAuto.status, 200);
  assert.equal(okAuto.headers.get('cache-control'), 'no-store');

  // Strict Host header validation (reject leading zeros, port 0, port > 65535, hostile hosts)
  for (const badHost of ['localhost:00080', 'localhost:0', 'localhost:65536', 'attacker.example', 'localhost.attacker.example']) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(`${f.base}/api/health`, { headers: { Host: badHost } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403, `Host ${badHost} must be rejected`);
  }

  // Strict Origin validation (reject userinfo, paths, queries; allow [::1])
  for (const badOrigin of ['http://user:pass@localhost:3210', 'http://localhost:3210/path', 'http://localhost:3210?q=1', 'ftp://localhost']) {
    const res = await fetch(`${f.base}/api/session`, { headers: { Origin: badOrigin } });
    assert.equal(res.status, 403, `Origin ${badOrigin} must be rejected`);
  }
  assert.equal((await fetch(`${f.base}/api/session`, { headers: { Origin: 'http://[::1]:3210' } })).status, 200);

  // Sec-Fetch-Site: cross-site blocked on /api/* (except /api/health) and /automation/*, but allowed on /mcp/:token with trusted Origin
  for (const route of ['/api/session', '/api/state', '/api/folders/unfiled/export-bundle']) {
    assert.equal((await fetch(`${f.base}${route}`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  }
  assert.equal((await fetch(`${f.base}/api/health`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 200);
  assert.equal((await fetch(`${f.base}/automation/list_characters`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.automationToken}`, 'Sec-Fetch-Site': 'cross-site' },
    body: '{}',
  })).status, 403);

  // /mcp/:token rejects cross-site when Origin is stripped, but accepts RisuAI Origin
  assert.equal((await fetch(f.mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })).status, 403);
  assert.equal((await fetch(f.mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Origin: 'https://risuai.net', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })).status, 200);

  // Unmatched /api/* returns JSON 404, not SPA HTML
  const missingApi = await fetch(`${f.base}/api/non-existent-endpoint`);
  assert.equal(missingApi.status, 404);
  assert.match(missingApi.headers.get('content-type') ?? '', /application\/json/);

  // Style prompt fields reject unbounded payloads
  const oversizedStyle = await fetch(`${f.base}/api/styles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Csrf': f.csrfToken },
    body: JSON.stringify({ name: 'test', stylePrompt: 'x'.repeat(25_000), qualityPrompt: '', suffixPrompt: '', negativePrompt: '' }),
  });
  assert.equal(oversizedStyle.status, 400);
});

test('readSafeZip and applyUpdateZipBuffer block Zip Slip, symlinks, reparse points, overlapping ranges, and zip bombs', async t => {
  // Path traversal, drive letters, NUL bytes, control chars
  for (const badName of ['../evil.txt', 'a/../../evil.txt', '/etc/passwd', 'C:\\evil.txt', 'sub/D:/evil.txt', 'bad\0.txt', 'bad\x07.txt']) {
    const zip = buildRawZip([{ name: badName, data: Buffer.from('x') }]);
    assert.throws(() => readSafeZip(zip, { maxEntries: 100, maxUnpackedBytes: 1024 * 1024 }));
  }

  // UNIX symlink and NTFS reparse point
  const unixLinkZip = buildRawZip([{ name: 'link.txt', data: Buffer.from('/etc/passwd'), attr: (0xa1ff << 16) >>> 0 }]);
  assert.throws(() => readSafeZip(unixLinkZip, { maxEntries: 100, maxUnpackedBytes: 1024 * 1024 }), /심볼릭 링크/);

  const ntfsReparseZip = buildRawZip([{ name: 'junction', data: Buffer.from('target'), versionMadeBy: 0x0a00, attr: 0x0400 }]);
  assert.throws(() => readSafeZip(ntfsReparseZip, { maxEntries: 100, maxUnpackedBytes: 1024 * 1024 }), /심볼릭 링크/);

  // Overlapping local file entries
  const overlapping = buildOverlappingZip('a.txt', 'b.txt', Buffer.from('payload'));
  assert.throws(() => readSafeZip(overlapping, { maxEntries: 100, maxUnpackedBytes: 1024 * 1024 }), /겹쳐/);

  // Excessive compression ratio (> 100:1 on > 1MB entry)
  const bombData = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const ratioBomb = buildRawZip([{ name: 'bomb.txt', data: bombData }]);
  assert.throws(() => readSafeZip(ratioBomb, { maxEntries: 100, maxUnpackedBytes: 500 * 1024 * 1024, maxCompressionRatio: 100 }), /압축 비율/);

  // Updater applies valid top-level-folder release ZIP safely and rejects attacks
  const updateRoot = await mkdtemp(path.join(os.tmpdir(), 'nai-updater-sec-'));
  t.after(() => rm(updateRoot, { recursive: true, force: true }));

  const validUpdate = buildRawZip([
    { name: 'NAI-Studio-v0.3.11/dist/server/index.js', data: Buffer.from('console.log("ok");') },
    { name: 'NAI-Studio-v0.3.11/package.json', data: Buffer.from('{"version":"0.3.11"}') },
    { name: 'NAI-Studio-v0.3.11/data/should-be-ignored.txt', data: Buffer.from('ignored') },
  ]);
  assert.equal(applyUpdateZipBuffer(validUpdate, updateRoot), 2);
  assert.equal(readFileSync(path.join(updateRoot, 'dist', 'server', 'index.js'), 'utf8'), 'console.log("ok");');
  assert.throws(() => readFileSync(path.join(updateRoot, 'data', 'should-be-ignored.txt')));

  for (const evilPath of ['../outside.js', 'pkg/../../outside.js', '/dist/abs.js', 'C:\\dist\\win.js']) {
    const badZip = buildRawZip([{ name: evilPath, data: Buffer.from('pwn') }]);
    assert.throws(() => applyUpdateZipBuffer(badZip, updateRoot));
  }
  assert.throws(() => applyUpdateZipBuffer(ratioBomb, updateRoot), /압축 비율/);

  // Symlink/junction write protection inside updateRoot
  const outsideTarget = await mkdtemp(path.join(os.tmpdir(), 'nai-updater-outside-'));
  t.after(() => rm(outsideTarget, { recursive: true, force: true }));
  const symlinkParent = path.join(updateRoot, 'src');
  try {
    symlinkSync(outsideTarget, symlinkParent, process.platform === 'win32' ? 'junction' : 'dir');
    const escapeZip = buildRawZip([{ name: 'src/server/pwn.ts', data: Buffer.from('evil') }]);
    assert.throws(() => applyUpdateZipBuffer(escapeZip, updateRoot), /심볼릭 링크/);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }
});

test('NovelAI ZIP decoding rejects zip bombs as uncertain without memory blowup', async t => {
  const bombData = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const ratioBomb = buildRawZip([{ name: 'image_0.png', data: bombData }]);
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(ratioBomb), {
    status: 201,
    headers: { 'content-type': 'application/zip' },
  }));
  await assert.rejects(
    generateImage({
      settings: { ...DEFAULT_SETTINGS, allowAnlas: true },
      prompt: '1girl',
      negativePrompt: '',
      seed: 1,
      references: [],
      token: 'test-token',
    }),
    err => err instanceof NovelAIError && err.kind === 'uncertain',
  );
});

test('risup decoder bounds decompression, MessagePack allocation headers, nesting, and blocks prototype pollution', () => {
  // Oversized input
  assert.throws(() => parseRisuPresetFile('huge.risup', Buffer.alloc(16 * 1024 * 1024 + 1)), /16MB/);

  // Gzip bomb inside risup
  const bombPayload = gzipSync(Buffer.alloc(34 * 1024 * 1024, 0x61));
  assert.throws(() => parseRisuPresetFile('bomb.risup', bombPayload), /올바른 RisuAI 프리셋/);

  // Giant MessagePack array header claiming 0xffffffff elements in 5 bytes
  const giantArray = Buffer.from([0xdd, 0xff, 0xff, 0xff, 0xff, 0x01]);
  assert.throws(() => parseRisuPresetFile('giant.risup', giantArray), /올바른 RisuAI 프리셋/);

  // Deeply nested MessagePack arrays (> 64)
  const deepNested = Buffer.concat([Buffer.alloc(80, 0x91), Buffer.from([0x01])]);
  assert.throws(() => parseRisuPresetFile('deep.risup', deepNested), /올바른 RisuAI 프리셋/);

  // Prototype pollution guard in JSON/default variables and evaluateCbs
  const pollutedJson = JSON.stringify({
    name: 'Proto Test',
    templateDefaultVariables: '__proto__=hacked\nconstructor=evil\nsafe=ok',
    promptTemplate: [{ type: 'plain', role: 'system', text: '{{setvar::__proto__::polluted}}{{getvar::safe}}' }],
  });
  const parsed = parseRisuPresetFile('proto.json', Buffer.from(pollutedJson));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.hasOwn(parsed.variables, '__proto__'), false);
  assert.equal(parsed.variables.safe, 'ok');
  const rendered = evaluateCbs('{{setvar::__proto__::bad}}{{settempvar::constructor::bad}}{{getvar::toString}}{{getvar::safe}}', parsed.variables);
  assert.equal(rendered, 'ok');
  assert.equal(({} as Record<string, unknown>).bad, undefined);
});

test('asset serving, export downloads, import_character_files, and folder backup enforce canonical path boundaries', async t => {
  const f = await setupServerFixture(t);
  const project = f.studio.createProject({ name: 'CON', exportName: 'CON' });
  const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: '#112233ff' } }).png().toBuffer();
  const asset = await f.studio.saveAsset(project.id, project.presets[0]!.id, png, 'imported', 'ok.png');

  // Hardened /assets-store headers & MIME checks
  const assetPathPart = new URL(asset.url, f.base).pathname;
  const imgRes = await fetch(`${f.base}${assetPathPart}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(imgRes.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(imgRes.headers.get('content-security-policy') ?? '', /sandbox/);

  const headRes = await fetch(`${f.base}${assetPathPart}`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers.get('content-length')), png.length);

  assert.equal((await fetch(`${f.base}${assetPathPart}`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${f.base}/assets-store/evil.svg`)).status, 404);
  assert.equal((await fetch(`${f.base}/assets-store/.hidden.png`)).status, 404);
  assert.equal((await fetch(`${f.base}/assets-store/${asset.id}.png%00.html`)).status, 400);

  // Tampered DB asset record rejected by studio.assetPath
  f.store.put<Asset>('assets', { ...asset, id: '../vault', url: '/assets-store/../vault.sqlite' });
  assert.throws(() => f.studio.assetPath('../vault'), /허용되지 않은/);
  f.store.put<Asset>('assets', { ...asset, url: `/assets-store/${asset.id}.svg` });
  assert.throws(() => f.studio.assetPath(asset.id), /허용되지 않은/);
  f.store.put<Asset>('assets', asset);

  // Export download checks valid UUID vs missing vs symlink escape
  const missingExport = await fetch(`${f.base}/api/exports/00000000-0000-4000-8000-000000000000/download`);
  assert.equal(missingExport.status, 404);
  assert.equal((await missingExport.text()).includes(f.store.exportsDir), false);

  // Symlink inside assetsDir escaping to studio.sqlite is blocked
  const escapedId = '11111111-1111-4111-8111-111111111111';
  try {
    symlinkSync(path.join(f.dir, 'studio.sqlite'), path.join(f.store.assetsDir, `${escapedId}.png`));
    assert.equal((await fetch(`${f.base}/assets-store/${escapedId}.png`)).status, 404);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }

  // import_character_files blocks UNC paths, device paths, NUL bytes, and symlinks to disallowed targets
  for (const badPath of ['\\\\evil-server\\share\\card.json', '//evil-server/share/card.json', '\\\\.\\pipe\\test.json', path.join(f.dir, 'bad\0.json')]) {
    await assert.rejects(() => runAutomation(f.studio, 'import_character_files', { paths: [badPath] }));
  }
  const secretSymlink = path.join(f.dir, 'smuggle.txt');
  const secretTarget = path.join(f.dir, 'secret.key');
  await writeFile(secretTarget, 'top-secret-key', 'utf8');
  try {
    symlinkSync(secretTarget, secretSymlink);
    await assert.rejects(() => runAutomation(f.studio, 'import_character_files', { paths: [secretSymlink] }), /지원하지 않는/);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }

  // Folder backup bundle sanitizes Windows reserved names, strips style.raw, and uses safe Content-Disposition
  const style = f.store.put('styles', {
    id: 'style-1',
    name: 'Test Style',
    stylePrompt: 'watercolor',
    qualityPrompt: 'best quality',
    suffixPrompt: '',
    negativePrompt: '',
    raw: { secretSource: 'should-not-export' },
  });
  const folder = f.studio.createFolder({ name: 'NUL' });
  f.studio.applyFolderStyle(folder.id, { stylePresetId: style.id });
  f.studio.moveProjects({ projectIds: [project.id], folderId: folder.id });
  const bundleRes = await fetch(`${f.base}/api/folders/${folder.id}/export-bundle`);
  assert.equal(bundleRes.status, 200);
  const disposition = bundleRes.headers.get('content-disposition') ?? '';
  assert.match(disposition, /^attachment; filename="folder-full-backup\.zip"; filename\*=UTF-8''/);
  const bundleFiles = readSafeZip(Buffer.from(await bundleRes.arrayBuffer()), { maxEntries: 100, maxUnpackedBytes: 10_000_000 });
  const folderJson = JSON.parse(bundleFiles.get('folder.json')!.toString('utf8')) as { stylePreset?: { raw?: unknown } };
  assert.equal(folderJson.stylePreset?.raw, undefined);
  assert.ok(bundleFiles.has('_CON/character.json'));
});

test('bind host resolution requires explicit opt-in for non-loopback addresses and Docker configs stay hardened', async () => {
  assert.equal(isLoopbackBindHost('127.0.0.1'), true);
  assert.equal(isLoopbackBindHost('localhost'), true);
  assert.equal(isLoopbackBindHost('::1'), true);
  assert.equal(isLoopbackBindHost('[::1]'), true);
  assert.equal(isLoopbackBindHost('0.0.0.0'), false);

  assert.equal(resolveBindHost({}), '127.0.0.1');
  assert.equal(resolveBindHost({ NAI_STUDIO_HOST: 'localhost' }), 'localhost');
  assert.equal(resolveBindHost({ NAI_STUDIO_HOST: '[::1]' }), '::1');
  assert.throws(() => resolveBindHost({ NAI_STUDIO_HOST: '0.0.0.0' }), /NAI_STUDIO_ALLOW_REMOTE_BIND=1/);
  assert.throws(() => resolveBindHost({ NAI_STUDIO_HOST: '::' }), /NAI_STUDIO_ALLOW_REMOTE_BIND=1/);
  assert.equal(resolveBindHost({ NAI_STUDIO_HOST: '0.0.0.0', NAI_STUDIO_ALLOW_REMOTE_BIND: '1' }), '0.0.0.0');

  const dockerfile = await readFile(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /NAI_STUDIO_HOST=127\.0\.0\.1/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /chmod 700 \/app\/data/);

  const compose = await readFile(path.join(ROOT, 'compose.yaml'), 'utf8');
  assert.match(compose, /127\.0\.0\.1:\$\{NAI_STUDIO_PORT:-3210\}:\$\{NAI_STUDIO_PORT:-3210\}/);
  assert.match(compose, /NAI_STUDIO_ALLOW_REMOTE_BIND:\s*"1"/);
  assert.match(compose, /cap_drop:\s*\n\s*-\s*ALL/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /read_only:\s*true/);

  const dockerignore = await readFile(path.join(ROOT, '.dockerignore'), 'utf8');
  for (const pattern of ['*.key', 'vault.key', 'server.lock', '*.pem', '*-token', '*.dpapi']) {
    assert.ok(dockerignore.includes(pattern), `${pattern} must be in .dockerignore`);
  }
});

test('LLM testProfile and HTTP error handler scrub API keys, CSRF tokens, and automation secrets', async t => {
  const f = await setupServerFixture(t, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5] }) });
  const apiKey = 'sk-secret-key+with/chars=987654';
  const profile = f.store.addLlmProfile({
    name: 'LeakTest',
    provider: 'openai-compatible',
    baseUrl: 'https://llm.example.test/v1',
    model: 'gpt-test',
    apiKey,
  });

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(f.base)) return origFetch(input, init);
    throw new Error(`network failure containing ${apiKey} and ${encodeURIComponent(apiKey)}`);
  }) as typeof fetch;

  const testRes = await origFetch(`${f.base}/api/llm/profiles/${profile.id}/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Csrf': f.csrfToken },
    body: '{}',
  });
  assert.equal(testRes.status, 400);
  const bodyText = await testRes.text();
  assert.equal(bodyText.includes(apiKey), false);
  assert.equal(bodyText.includes(encodeURIComponent(apiKey)), false);
  assert.match(bodyText, /\[REDACTED\]/);

  // Ensure automation error responses scrub automation token if reflected
  const origProject = f.studio.project.bind(f.studio);
  f.studio.project = (id: string) => {
    if (id === 'echo-secret') throw new Error(`leaked ${f.automationToken}`);
    return origProject(id);
  };
  const leakRes = await origFetch(`${f.base}/automation/read_character`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.automationToken}` },
    body: JSON.stringify({ projectId: 'echo-secret' }),
  });
  assert.equal(leakRes.status, 400);
  const leakText = await leakRes.text();
  assert.equal(leakText.includes(f.automationToken), false);
  assert.match(leakText, /\[REDACTED\]/);
});
