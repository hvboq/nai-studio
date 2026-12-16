import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import sharp from 'sharp';
import AdmZip from 'adm-zip';
import tar from 'tar-stream';
import { createApp } from '../src/server/index.js';
import { Studio } from '../src/server/studio.js';
import { Store } from '../src/server/store.js';
import type { Asset, Job, Project, StylePreset } from '../src/shared/types.js';
import { mechanicalPlan } from './helpers.js';

const automationToken = 'http-test-automation-secret-never-a-real-token';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-http-test-'));
  const store = new Store(dir, Buffer.alloc(32, 17));
  let generationCalls = 0, subscriptionCalls = 0;
  const studio = new Studio(store, {
    startWorker: false,
    generate: async () => { generationCalls++; throw new Error('A route test must not generate an image'); },
    subscription: async () => { subscriptionCalls++; return { active: true, tier: 3, quota: 82, unavailable: false, anlas: 100 }; },
  });
  const server = createApp(studio, { automationToken }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('nai-http-test-'));
    await rm(dir, { recursive: true, force: true });
    assert.equal(generationCalls, 0, 'HTTP tests never invoke a generation provider');
  });
  const session = await fetch(`${base}/api/session`).then(r => r.json()) as { csrfToken: string };
  async function request(route: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) {
    return fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json', 'X-Studio-Csrf': session.csrfToken, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function json<T = Record<string, unknown>>(route: string, method = 'GET', body?: unknown, status = 200) {
    const response = await request(route, method, body);
    const value = await response.json();
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(value)}`);
    return value as T;
  }
  async function automation(tool: string, args: unknown = {}, token: string | null = automationToken) {
    return fetch(`${base}/automation/${tool}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token === null ? {} : { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(args) });
  }
  async function upload(route: string, files: Array<{ filename: string; bytes: Buffer }>, fields: Record<string, string> = {}) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    for (const file of files) form.append(route === '/api/import' ? 'files' : 'file', new Blob([new Uint8Array(file.bytes)]), file.filename);
    return fetch(`${base}${route}`, { method: 'POST', headers: { 'X-Studio-Csrf': session.csrfToken }, body: form });
  }
  return { dir, store, studio, base, request, json, automation, upload, csrf: session.csrfToken, subscriptionCalls: () => subscriptionCalls };
}

async function tarFixture(entries: Array<{ name: string; bytes: Buffer }>) {
  const pack = tar.pack(), chunks: Buffer[] = [];
  const complete = new Promise<Buffer>((resolve, reject) => {
    pack.on('data', chunk => { if (Buffer.isBuffer(chunk)) chunks.push(chunk); });
    pack.on('end', () => resolve(Buffer.concat(chunks)));
    pack.on('error', reject);
  });
  for (const entry of entries) pack.entry({ name: entry.name }, entry.bytes);
  pack.finalize();
  return complete;
}

function sdProject() {
  return {
    version: 1, name: '뇨루 캐릭터', selectedWorkflow: { workflowType: 'SDImageGenEasy', presetName: '가져온 그림체' },
    presets: { SDImageGenEasy: [{ type: 'SDImageGenEasy', name: '가져온 그림체', frontPrompt: '  artist:imported,  ', backPrompt: 'quality suffix', uc: 'bad hands', unknownSetting: 123 }] },
    presetShareds: { SDImageGenEasy: { characterPrompt: 'pink hair, cat ears' } },
    scenes: { happy: { name: '기쁜 표정', slots: [[{ prompt: 'smile' }]], imageMap: ['one.png', 'two.png'], mains: ['one.png'] } },
    inpaints: {}, library: {}, unknownProjectSetting: { retained: true },
  };
}

test('HTTP requires CSRF for user writes and rejects hostile Origin and Host headers', async t => {
  const f = await fixture(t);
  for (const headers of [{}, { 'X-Studio-Csrf': 'wrong' }] as Record<string, string>[]) {
    const response = await fetch(`${f.base}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ name: 'forbidden' }) });
    assert.equal(response.status, 403);
  }
  assert.equal((await f.request('/api/session', 'GET', undefined, { Origin: 'https://attacker.example' })).status, 403);
  assert.equal((await f.request('/api/projects', 'POST', { name: 'forbidden' }, { Origin: 'null' })).status, 403);
  // Fetch owns the Host header; use the native client to exercise a DNS-rebinding Host value.
  const hostileHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${f.base}/api/health`, { headers: { Host: 'attacker.example' } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject); request.end();
  });
  assert.equal(hostileHostStatus, 403);
  assert.equal(f.store.list('projects').length, 0);
  assert.equal((await fetch(`${f.base}/api/shutdown`, { method: 'POST' })).status, 403);
  await f.json('/api/shutdown', 'POST', {}, 503);
  const health = await f.request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.match(health.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/u);
  const project = await f.json<Project>('/api/projects', 'POST', { name: '정상 캐릭터' }, 201);
  assert.equal(project.presets.length, 16);
});

test('automation authentication and strict plan fields protect user style settings', async t => {
  const f = await fixture(t);
  for (const token of [null, 'wrong']) assert.equal((await f.automation('list_characters', {}, token)).status, 403);
  assert.equal((await f.automation('list_characters')).status, 200);
  await f.json('/api/settings', 'POST', { stylePrompt: '  locked artist,  ', qualityPrompt: '{{quality}}', framing: 'cowboy_shot', background: 'white' });
  const locked = f.store.settings;
  const response = await f.automation('create_character', { name: '계획 대상', sheet: '분홍 머리의 캐릭터' });
  assert.equal(response.status, 200);
  const project = await response.json() as Project;
  const plan = mechanicalPlan(project, f.store.settings);
  for (const extra of [{ stylePrompt: 'hijack' }, { settings: { qualityPrompt: 'hijack' } }, { framing: 'full_body' }]) {
    assert.equal((await f.automation('apply_character_plan', { ...plan, ...extra })).status, 400);
  }
  assert.equal((await f.automation('create_character', { name: 'bad', stylePrompt: 'hijack' })).status, 400);
  assert.equal((await f.automation('save_settings', { stylePrompt: 'hijack' })).status, 403);
  const styleInjection=structuredClone(plan);styleInjection.design.identity.hair.tags='watercolor, masterpiece';
  assert.equal((await f.automation('apply_character_plan', styleInjection)).status, 400);
  for (const prompt of ['transparent background', 'black background', 'white background']) {
    assert.equal((await f.automation('apply_character_plan', { ...plan, presets: plan.presets.map((preset,index)=>index===0?{...preset,prompt}:preset) })).status, 400, prompt);
  }
  assert.equal((await f.automation('apply_character_plan', plan)).status, 200);
  assert.deepEqual(f.store.settings, locked);
  assert.match(f.studio.project(project.id).characterTags, /pink hair, short hair, bob cut/u);
  assert.match(f.studio.project(project.id).characterTags, /black jacket, white shirt/u);
  const generationSettings = await f.automation('get_generation_settings');
  assert.deepEqual((await generationSettings.json() as { settings: unknown }).settings, locked);
  assert.equal(f.store.list('jobs').length, 0);
});

test('automation create_character cannot bypass the plan style and quality tag restriction', async t => {
  const f = await fixture(t);
  for (const field of ['characterTags', 'negativeTags']) {
    for (const prompt of ['watercolor, masterpiece', 'white background']) {
      const response = await f.automation('create_character', { name: '차단 대상', [field]: prompt });
      assert.equal(response.status, 400, `${field} must use the same tag restriction as apply_character_plan`);
    }
  }
  assert.equal(f.store.list('projects').length, 0);
});

test('design brief preserves short input and manual generation stays available without masquerading as an AI design', async t => {
  const f=await fixture(t);
  const sheet='음침, 주근깨, 부스스, 작은 체구';
  const project=await f.json<Project>('/api/projects','POST',{name:'설계 전 캐릭터',sheet},201);
  assert.ok(project.presets.every(p=>p.prompt===''));
  const brief=await f.json<{sheet:string;sourceRevision:number;sourceFingerprint:string;requiredPresets:unknown[];lockedSettings:unknown;request:string}>(`/api/projects/${project.id}/design-brief`);
  assert.equal(brief.sheet,sheet);
  assert.equal(brief.sourceRevision,project.revision);
  assert.equal(brief.sourceFingerprint,mechanicalPlan(project).sourceFingerprint);
  assert.equal(brief.requiredPresets.length,16);
  assert.deepEqual(brief.lockedSettings,f.store.settings);
  assert.ok(brief.request.includes(project.id));
  const automatedBrief=await f.automation('get_design_brief',{projectId:project.id});
  assert.equal(automatedBrief.status,200);
  assert.deepEqual(await automatedBrief.json(),brief);
  const batch={projectIds:[project.id],presetIds:[project.presets[0].id]};
  await f.json('/api/generate','POST',batch,400);
  await f.json(`/api/projects/${project.id}`,'PATCH',{characterTags:'black hair, brown eyes, black jacket'});
  await f.json(`/api/projects/${project.id}/presets/${project.presets[0].id}`,'PATCH',{prompt:'closed mouth, lowered shoulders'});
  assert.equal((await f.automation('queue_generation',batch)).status,400,'manual tags must not be labelled an AI design');
  assert.equal((await f.json<{queued:number}>('/api/generate','POST',batch)).queued,1);
  assert.equal(f.studio.project(project.id).design,undefined);
});

test('user project/preset/settings/style CRUD validates inputs and preserves editable spelling', async t => {
  const f = await fixture(t);
  const project = await f.json<Project>('/api/projects', 'POST', { name: '뇨루', exportName: 'Nyoru Kim', sheet: 'character sheet' }, 201);
  const route = `/api/projects/${project.id}`;
  await f.json(route, 'PATCH', { characterTags: 'pink hair', exportName: 'Nyoru Kim' });
  const preset = await f.json<{ id: string }>(`${route}/presets`, 'POST', { key: 'custom', label: '직접 추가', prompt: 'wave' }, 201);
  await f.json(`${route}/presets/${preset.id}`, 'PATCH', { prompt: 'smile, wave', enabled: false });
  await f.json(`${route}/presets`, 'POST', { key: 'custom', label: '중복', prompt: '' }, 400);
  await f.json(`${route}/presets/${preset.id}`, 'DELETE');
  assert.equal(f.studio.project(project.id).presets.length, 16);
  assert.equal(f.studio.project(project.id).exportName, 'Nyoru Kim');
  await f.json('/api/settings', 'POST', { width: 65 }, 400);
  await f.json('/api/settings', 'POST', { unknownField: true }, 400);
  const style = await f.json<{ id: string }>('/api/styles', 'POST', { name: '직접 저장', stylePrompt: '  artist:mine  ', qualityPrompt: 'quality', suffixPrompt: 'suffix', negativePrompt: 'bad' });
  assert.equal(f.store.settings.stylePrompt, '');
  await f.json(`/api/styles/${style.id}/apply`, 'POST', {});
  assert.equal(f.store.settings.stylePrompt, '  artist:mine  ');
  await f.json(`/api/styles/${style.id}`, 'DELETE');
  assert.equal(f.store.list('styles').length, 0);
  await f.json(route, 'DELETE');
  await f.json(route, 'GET', undefined, 404);
});

test('account routes use mock quota checks and never disclose stored tokens', async t => {
  const f = await fixture(t), token = 'unit-test-novelai-token-not-real';
  const created = await f.json<{ id: string; tokenHint: string }>('/api/accounts', 'POST', { name: '테스트 계정', token }, 201);
  assert.ok(created.tokenHint.endsWith(token.slice(-4)));
  await f.json(`/api/accounts/${created.id}`, 'PATCH', { name: '새 이름', priority: 3 });
  const checked = await f.json<{ quota: number; status: string }>(`/api/accounts/${created.id}/check`, 'POST', {});
  assert.equal(checked.quota, 82);
  assert.equal(checked.status, 'ready');
  assert.equal(f.subscriptionCalls(), 1);
  const state = await (await f.request('/api/state')).text();
  assert.ok(!state.includes(token));
  assert.ok(!state.includes('encryptedToken'));
  const stored = f.store.get<{ encryptedToken: string }>('accounts', created.id)!;
  assert.notEqual(stored.encryptedToken, token);
  assert.equal(f.store.token(created.id), token);
  await f.json(`/api/accounts/${created.id}`, 'DELETE');
  assert.equal(f.store.accounts().length, 0);
});

test('HTTP and automation queue operations use locked snapshots without dispatching a provider', async t => {
  const f = await fixture(t);
  const project = await f.json<Project>('/api/projects', 'POST', { name: 'Queue target', characterTags: 'pink hair' }, 201);
  await f.json('/api/settings', 'POST', { stylePrompt: 'locked style', qualityPrompt: 'locked quality', framing: 'upper_body' });
  const request = { projectIds: [project.id], presetIds: [project.presets[0].id] };
  assert.equal((await f.automation('queue_generation', { ...request, settings: { stylePrompt: 'hijack' } })).status, 400);
  assert.equal((await f.automation('queue_generation', request)).status, 400, 'automatic generation cannot bypass an unplanned design');
  assert.equal(f.store.list('jobs').length,0);
  const planResponse=await f.automation('apply_character_plan',mechanicalPlan(f.studio.project(project.id), f.store.settings));
  assert.equal(planResponse.status,200,await planResponse.text());
  const response = await f.automation('queue_generation', request);
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { queued: number }).queued, 1);
  const firstJob = f.store.list<Job>('jobs')[0];
  assert.equal(firstJob.settings.stylePrompt, 'locked style');
  assert.match(firstJob.prompt, /^locked style, locked quality, 1girl, adult, petite/u);
  assert.match(firstJob.prompt, /pink hair, short hair, bob cut/u);
  assert.match(firstJob.prompt, /upper body, white background/u);
  const duplicate = await f.json<{ queued: number }>('/api/generate', 'POST', request);
  assert.equal(duplicate.queued, 0);
  await f.json('/api/settings', 'POST', { stylePrompt: 'new user style' });
  assert.equal(f.store.list<Job>('jobs')[0].settings.stylePrompt, 'locked style');
  assert.equal((await f.automation('pause_generation')).status, 200);
  assert.equal(f.store.paused, true);
  await f.json('/api/queue/resume', 'POST', {});
  assert.equal(f.store.paused, false);
  await f.json(`/api/queue/${firstJob.id}/cancel`, 'POST', {});
  assert.equal(f.store.get<Job>('jobs', firstJob.id)?.status, 'cancelled');
  const retry = await f.json<{ queued: number }>(`/api/queue/${firstJob.id}/retry`, 'POST', {});
  assert.equal(retry.queued, 1);
  assert.equal(f.store.list<Job>('jobs')[1].settings.stylePrompt, 'new user style');
  assert.equal((await f.automation('get_queue_status')).status, 200);
});

test('SD backup images stay archived until selection and export as exact alpha WebP names', async t => {
  const f = await fixture(t);
  await f.json('/api/settings', 'POST', { stylePrompt: 'user locked', qualityPrompt: 'user quality' });
  const locked = f.store.settings, source = sdProject();
  const png = await sharp({ create: { width: 4, height: 3, channels: 4, background: { r: 255, g: 30, b: 80, alpha: 0.4 } } }).png().toBuffer();
  const archive = await tarFixture([
    { name: 'project.json', bytes: Buffer.from(JSON.stringify(source)) },
    { name: 'outs/happy/one.png', bytes: png },
    { name: 'outs/happy/two.png', bytes: png },
    { name: 'references/ref.png', bytes: png },
  ]);
  const response = await f.upload('/api/import', [{ filename: 'backup.tar', bytes: archive }]);
  assert.equal(response.status, 200);
  const imported = await response.json() as { projects: Project[]; styles: StylePreset[]; warnings: string[] };
  assert.equal(imported.projects.length, 1, imported.warnings.join('\n'));
  const project = imported.projects[0], preset = project.presets[0];
  assert.equal(project.name, '뇨루 캐릭터');
  assert.equal(preset.key, 'scene_001');
  assert.match(imported.warnings.join('\n'), /기쁜 표정/u, 'a renamed source key is explicitly reported');
  assert.equal(preset.resultAssetId, null);
  assert.deepEqual(project.references, []);
  assert.deepEqual(f.store.settings, locked);
  assert.equal(f.store.list('jobs').length, 0);
  const assets = f.store.list<Asset>('assets');
  assert.equal(assets.length, 3);
  const outputs = assets.filter(a => a.kind === 'imported');
  assert.equal(outputs.length, 2);
  assert.ok(outputs.every(a => a.presetId === preset.id));
  assert.equal(assets.find(a => a.kind === 'reference')?.presetId, null);
  assert.equal(imported.styles[0].stylePrompt, source.presets.SDImageGenEasy[0].frontPrompt);
  assert.equal(imported.styles[0].raw, undefined, 'raw source metadata is not sent in routine UI payloads');
  assert.deepEqual(f.store.get<StylePreset>('styles', imported.styles[0].id)?.raw, source.presets.SDImageGenEasy[0]);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.store.importsDir, `${project.id}.json`), 'utf8')), source);
  assert.ok((await readdir(f.store.importsDir)).some(name => name.endsWith('-backup.tar')));
  await f.json('/api/export', 'POST', { projectIds: [project.id] }, 400);
  await f.json(`/api/assets/${outputs[1].id}/select`, 'POST', {});
  assert.equal(f.studio.project(project.id).presets[0].resultAssetId, outputs[1].id);
  const result = await f.json<{ id: string; files: Array<{ name: string; assetId: string }>; downloadUrl: string; folderPath: string }>('/api/export', 'POST', { projectIds: [project.id] });
  const expected = '뇨루 캐릭터/뇨루 캐릭터_scene_001.webp';
  assert.deepEqual(result.files.map(file => [file.name, file.assetId]), [[expected, outputs[1].id]]);
  assert.equal(result.downloadUrl, `/api/exports/${result.id}/download`);
  const download = await f.request(result.downloadUrl);
  assert.equal(download.status, 200);
  const zip = new AdmZip(Buffer.from(await download.arrayBuffer()));
  assert.deepEqual(zip.getEntries().map(entry => entry.entryName), [expected]);
  const webp = zip.readFile(expected)!;
  const metadata = await sharp(webp).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.hasAlpha, true);
  assert.deepEqual(await readFile(path.join(result.folderPath, expected)), webp);
  assert.deepEqual(await readFile(f.studio.assetPath(outputs[1].id)), png);
  await f.json(`/api/assets/${outputs[1].id}`, 'DELETE');
  assert.equal(f.studio.project(project.id).presets[0].resultAssetId, null);
  assert.equal(f.studio.project(project.id).presets[0].suppressed, true);
  await f.json(`/api/assets/${outputs[0].id}/select`, 'POST', {});
  assert.equal(f.studio.project(project.id).presets[0].resultAssetId, outputs[0].id);
  assert.equal(f.studio.project(project.id).presets[0].suppressed, false);
});

test('image uploads, missing assets and export path inputs fail without leaking files', async t => {
  const f = await fixture(t);
  const first = await f.json<Project>('/api/projects', 'POST', { name: 'First' }, 201);
  const second = await f.json<Project>('/api/projects', 'POST', { name: 'Second' }, 201);
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#fff8' } }).png().toBuffer();
  const invalid = await f.upload(`/api/projects/${first.id}/assets`, [{ filename: 'fake.png', bytes: Buffer.from('not an image') }], { presetId: first.presets[0].id });
  assert.equal(invalid.status, 400);
  const wrongPreset = await f.upload(`/api/projects/${first.id}/assets`, [{ filename: 'real.png', bytes: png }], { presetId: second.presets[0].id });
  assert.equal(wrongPreset.status, 404);
  const response = await f.upload(`/api/projects/${first.id}/assets`, [{ filename: 'replacement.png', bytes: png }], { presetId: first.presets[0].id, kind: 'edited' });
  assert.equal(response.status, 201);
  const asset = await response.json() as Asset;
  assert.equal(f.studio.project(first.id).presets[0].resultAssetId, asset.id);
  await f.json(`/api/projects/${second.id}`, 'PATCH', { references: [{ assetId: asset.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }] }, 400);
  await f.json('/api/assets/missing/select', 'POST', {}, 400);
  await f.json('/api/exports/..%2Fstudio.sqlite/download', 'GET', undefined, 400);
  const traversal = await f.request('/assets-store/..%2Fstudio.sqlite');
  const traversalBody = Buffer.from(await traversal.arrayBuffer());
  assert.notEqual(traversalBody.subarray(0, 16).toString(), 'SQLite format 3\0');
  if (traversal.status === 200) assert.match(traversal.headers.get('content-type') ?? '', /text\/html/u, 'a built SPA may serve its fallback page, never the database');
  await f.json(`/api/projects/${first.id}`, 'PATCH', { exportName: '../escape' });
  await f.json('/api/export', 'POST', { projectIds: [first.id] }, 400);
  assert.deepEqual(await readdir(f.store.exportsDir), []);
});

test('import routes preserve source files, report unsupported inputs and validate MCP paths', async t => {
  const f = await fixture(t);
  const card = Buffer.from(JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: '시트 캐릭터', description: '<script>do not execute</script>' } }));
  const sourceFile = path.join(f.dir, 'card.json');
  await writeFile(sourceFile, card);
  assert.equal((await f.automation('import_character_files', { paths: ['card.json'] })).status, 400);
  assert.equal((await f.automation('import_character_files', { paths: [path.join(f.dir, 'bad.exe')] })).status, 400);
  const response = await f.automation('import_character_files', { paths: [sourceFile] });
  assert.equal(response.status, 200);
  assert.equal(f.store.list<Project>('projects')[0].name, '시트 캐릭터');
  assert.match(f.store.list<Project>('projects')[0].sheet, /<script>do not execute/u);
  assert.deepEqual(await readFile(sourceFile), card);
  const plainPng = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#fff' } }).png().toBuffer();
  const unsafeTar = await tarFixture([{ name: '../project.json', bytes: card }]);
  const upload = await f.upload('/api/import', [
    { filename: 'ordinary.png', bytes: plainPng }, { filename: 'unsupported.js', bytes: Buffer.from('never execute') }, { filename: 'unsafe.tar', bytes: unsafeTar },
  ]);
  assert.equal(upload.status, 200);
  const result = await upload.json() as { projects: Project[]; warnings: string[] };
  assert.equal(result.projects.length, 0);
  assert.ok(result.warnings.length >= 3);
  assert.equal(f.store.list('projects').length, 1);
  assert.equal(f.store.list('jobs').length, 0);
  const partlyInvalid = Buffer.from(JSON.stringify([
    { name: 'valid sibling', description: 'valid' }, { name: 'x'.repeat(161), description: 'invalid name' },
  ]));
  const invalidUpload = await f.upload('/api/import', [{ filename: 'partly-invalid.json', bytes: partlyInvalid }]);
  assert.equal(invalidUpload.status, 200);
  const invalidResult = await invalidUpload.json() as { projects: Project[]; warnings: string[] };
  assert.equal(invalidResult.projects.length, 0);
  assert.ok(invalidResult.warnings.length > 0);
  assert.equal(f.store.list('projects').length, 1, 'invalid sibling metadata does not leave a partially imported project');
});

test('POST /api/projects/:id/assets and /api/import error warnings preserve UTF-8 Korean filenames', async t => {
  const f = await fixture(t);
  const project = await f.json<Project>('/api/projects', 'POST', { name: '한글파일테스트' }, 201);
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#abcdef' } }).png().toBuffer();

  const upload = await f.upload(`/api/projects/${project.id}/assets`, [{ filename: '기쁨_표정.png', bytes: png }], { kind: 'imported', presetId: project.presets[0]!.id });
  assert.equal(upload.status, 201);
  const asset = await upload.json() as Asset;
  assert.equal(asset.filename, '기쁨_표정.png');

  const brokenJson = await f.upload('/api/import', [{ filename: '깨진_캐릭터.json', bytes: Buffer.from('{not valid json') }]);
  assert.equal(brokenJson.status, 200);
  const importRes = await brokenJson.json() as { warnings: string[] };
  assert.ok(importRes.warnings.some(w => w.includes('깨진_캐릭터.json')), `expected Korean filename in warning, got: ${JSON.stringify(importRes.warnings)}`);
});

test('HTTP accepts browser write requests from IPv6 loopback origin http://[::1]:port', async t => {
  const f = await fixture(t);
  const res = await f.request('/api/projects', 'POST', { name: 'IPv6 로컬 테스트' }, { Origin: 'http://[::1]:3210' });
  assert.equal(res.status, 201, `Expected 201 for http://[::1]:3210 origin, got ${res.status}`);
  const created = await res.json() as Project;
  assert.equal(created.name, 'IPv6 로컬 테스트');
});
