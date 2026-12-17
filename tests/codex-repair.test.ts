import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { createApp, runAutomation } from '../src/server/index.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { getAssetForEdit, importEditedAsset } from '../src/server/codex-repair.js';
import type { Asset } from '../src/shared/types.js';

const originalPng = await sharp({ create: { width: 32, height: 24, channels: 4, background: '#ff9dc8' } }).png().toBuffer();
const editedPng = await sharp({ create: { width: 32, height: 24, channels: 4, background: '#704455' } }).png().toBuffer();
const automationToken = 'codex-repair-test-token-not-a-provider-token';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-codex-repair-test-'));
  const store = new Store(dir, Buffer.alloc(32, 71));
  let providerCalls = 0;
  const forbidden = async () => { providerCalls++; throw new Error('Repair handoff tests must never call a provider'); };
  const studio = new Studio(store, { startWorker: false, generate: forbidden, subscription: forbidden });
  const server = createApp(studio, { automationToken }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
    await studio.close(); store.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('nai-codex-repair-test-'));
    await rm(dir, { recursive: true, force: true });
    assert.equal(providerCalls, 0);
  });
  studio.saveSettings({ stylePrompt: '  locked artist prefix,  ', qualityPrompt: '{{locked quality}}', framing: 'upper_body' });
  const project = studio.createProject({ name: '곽미정', exportName: 'Gwak Mijeong', sheet: '성인 여성. 녹색 눈동자와 길고 가는 눈매.', characterTags: '1girl, green eyes' });
  const presetId = project.presets[0]!.id;
  studio.updatePreset(project.id, presetId, { prompt: 'closed mouth, looking at viewer', interpretation: '상대를 차분하게 바라본다.' });
  const source = await studio.saveAsset(project.id, presetId, originalPng, 'imported', 'original.png');
  const imagePath = path.join(dir, 'codex-edited.png');
  await writeFile(imagePath, editedPng);
  async function request(tool: string, args: unknown, token: string | null = automationToken) {
    return fetch(`${base}/automation/${tool}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(args) });
  }
  return { dir, store, studio, projectId: project.id, presetId, source, imagePath, request };
}

test('Codex edit context reads the exact asset, includes a decodable preview, and excludes account secrets', async t => {
  const f = await fixture(t);
  const secret = 'test-provider-secret-never-return-this';
  f.store.addAccount('Private test account', secret);
  await f.studio.saveAsset(f.projectId, f.presetId, editedPng, 'imported', 'newer-selection.png');
  const response = await f.request('get_asset_for_edit', { assetId: f.source.id });
  assert.equal(response.status, 200);
  const context = await response.json() as Awaited<ReturnType<typeof getAssetForEdit>>;
  assert.equal(context.assetId, f.source.id);
  assert.equal(context.projectId, f.projectId);
  assert.equal(context.presetId, f.presetId);
  assert.ok(path.isAbsolute(context.sourcePath));
  assert.deepEqual(await readFile(context.sourcePath), originalPng);
  assert.match(context.contextToken, /^[a-f0-9]{64}$/);
  assert.equal(context.project.sheet, f.studio.project(f.projectId).sheet);
  assert.equal(context.preset.prompt, 'closed mouth, looking at viewer');
  assert.equal(context.lockedSettings.stylePrompt, '  locked artist prefix,  ');
  assert.equal(context.preview.mimeType, 'image/webp');
  const preview = await sharp(Buffer.from(context.preview.data, 'base64')).metadata();
  assert.equal(preview.width, 32); assert.equal(preview.height, 24);
  assert.doesNotMatch(JSON.stringify(context), /test-provider-secret|Private test account|encryptedToken|tokenHint/);
});

test('Codex imports a repaired image into the same preset, preserves the original bytes, and leaves settings unchanged', async t => {
  const f = await fixture(t), context = await getAssetForEdit(f.studio, { assetId: f.source.id });
  const settings = f.store.settings;
  const response = await f.request('import_edited_asset', { sourceAssetId: f.source.id, contextToken: context.contextToken, imagePath: f.imagePath, summary: '오른손을 수정하고 눈매와 화풍을 유지함.' });
  assert.equal(response.status, 200);
  const result = await response.json() as Awaited<ReturnType<typeof importEditedAsset>>;
  assert.equal(result.adopted, true); assert.equal(result.stale, false);
  assert.notEqual(result.asset.id, f.source.id);
  assert.equal(result.asset.kind, 'edited');
  assert.equal(result.asset.projectId, f.projectId); assert.equal(result.asset.presetId, f.presetId);
  assert.equal(f.studio.preset(f.studio.project(f.projectId), f.presetId).resultAssetId, result.asset.id);
  assert.deepEqual(await readFile(f.studio.assetPath(f.source.id)), originalPng);
  assert.deepEqual(await readFile(f.studio.assetPath(result.asset.id)), editedPng);
  assert.equal(f.store.list<Asset>('assets').length, 2);
  assert.deepEqual(f.store.settings, settings);
  assert.equal(f.store.list('jobs').length, 0);
});

for (const change of ['project', 'preset', 'settings', 'selection'] as const) {
  test(`Codex repair with a stale ${change} context is kept in history without replacing the current image`, async t => {
    const f = await fixture(t), context = await getAssetForEdit(f.studio, { assetId: f.source.id });
    if (change === 'project') f.studio.updateProject(f.projectId, { sheet: '주인님이 새로 수정한 캐릭터 시트' });
    if (change === 'preset') f.studio.updatePreset(f.projectId, f.presetId, { prompt: 'smile' });
    if (change === 'settings') f.studio.saveSettings({ stylePrompt: 'new user-owned style' });
    if (change === 'selection') await f.studio.saveAsset(f.projectId, f.presetId, originalPng, 'imported', 'manual-choice.png');
    const before = f.studio.project(f.projectId), settings = f.store.settings;
    const result = await importEditedAsset(f.studio, { sourceAssetId: f.source.id, contextToken: context.contextToken, imagePath: f.imagePath, summary: '늦게 도착한 수정 결과' });
    assert.equal(result.adopted, false); assert.equal(result.stale, true); assert.equal(result.asset.stale, true);
    assert.deepEqual(f.studio.project(f.projectId), before);
    assert.deepEqual(f.store.settings, settings);
    assert.deepEqual(await readFile(f.studio.assetPath(f.source.id)), originalPng);
    assert.deepEqual(await readFile(f.studio.assetPath(result.asset.id)), editedPng);
  });
}

test('Codex rechecks the source context after asynchronous asset storage', async t => {
  const f = await fixture(t), context = await getAssetForEdit(f.studio, { assetId: f.source.id });
  const originalSave = f.studio.saveAsset.bind(f.studio);
  f.studio.saveAsset = async (...args: Parameters<Studio['saveAsset']>) => {
    const saved = await originalSave(...args);
    f.studio.updatePreset(f.projectId, f.presetId, { prompt: 'angry' });
    return saved;
  };
  const result = await importEditedAsset(f.studio, { sourceAssetId: f.source.id, contextToken: context.contextToken, imagePath: f.imagePath, summary: '수정본 저장 중 수동 변경' });
  assert.equal(result.adopted, false); assert.equal(result.stale, true);
  const preset = f.studio.preset(f.studio.project(f.projectId), f.presetId);
  assert.equal(preset.prompt, 'angry'); assert.equal(preset.resultAssetId, f.source.id);
});

test('Codex image bytes can be imported without an output file path', async t => {
  const f = await fixture(t), context = await getAssetForEdit(f.studio, { assetId: f.source.id });
  const result = await importEditedAsset(f.studio, { sourceAssetId: f.source.id, contextToken: context.contextToken, imageBase64: editedPng.toString('base64'), summary: '내장 이미지 도구 결과 등록' });
  assert.equal(result.adopted, true);
  assert.deepEqual(await readFile(f.studio.assetPath(result.asset.id)), editedPng);
});

test('Codex handoff HTTP routes require authentication and reject unknown schema fields', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('get_asset_for_edit', { assetId: f.source.id }, null)).status, 403);
  assert.equal((await f.request('import_edited_asset', {}, 'wrong-token')).status, 403);
  assert.equal((await f.request('get_asset_for_edit', { assetId: f.source.id, imagePath: f.imagePath })).status, 400);
  const context = await getAssetForEdit(f.studio, { assetId: f.source.id });
  const response = await f.request('import_edited_asset', { sourceAssetId: f.source.id, contextToken: context.contextToken, imagePath: f.imagePath, summary: '수정', projectId: 'different-project' });
  assert.equal(response.status, 400);
  assert.equal(f.store.list('assets').length, 1);
});

test('Codex rejects unsupported files, invalid bytes, ambiguous image sources, and oversized files without mutation', async t => {
  const f = await fixture(t), context = await getAssetForEdit(f.studio, { assetId: f.source.id });
  const common = { sourceAssetId: f.source.id, contextToken: context.contextToken, summary: '잘못된 입력 검사' };
  const invalidImage = path.join(f.dir, 'not-an-image.png');
  await writeFile(invalidImage, 'This is not an image.');
  const oversized = path.join(f.dir, 'too-big.png');
  const handle = await open(oversized, 'w');
  try { await handle.truncate(32 * 1024 * 1024 + 1); } finally { await handle.close(); }
  const badInputs = [
    {}, { imagePath: 'relative.png' }, { imagePath: 'https://example.com/image.png' },
    { imagePath: f.dir }, { imagePath: path.join(f.dir, 'missing.png') },
    { imagePath: invalidImage }, { imagePath: oversized },
    { imageBase64: 'not base64!' }, { imageBase64: Buffer.from('not an image').toString('base64') },
    { imagePath: f.imagePath, imageBase64: editedPng.toString('base64') },
  ];
  const before = f.studio.project(f.projectId);
  for (const input of badInputs) await assert.rejects(() => runAutomation(f.studio, 'import_edited_asset', { ...common, ...input }));
  assert.equal(f.store.list('assets').length, 1);
  assert.deepEqual(f.studio.project(f.projectId), before);
});

test('Codex rejects missing sources and reference-only images instead of inventing a target preset', async t => {
  const f = await fixture(t), context = await getAssetForEdit(f.studio, { assetId: f.source.id });
  const reference = await f.studio.saveAsset(f.projectId, null, originalPng, 'reference', 'reference.png', false);
  await assert.rejects(() => getAssetForEdit(f.studio, { assetId: reference.id }));
  await f.studio.deleteAsset(f.source.id);
  await assert.rejects(() => getAssetForEdit(f.studio, { assetId: f.source.id }));
  await assert.rejects(() => importEditedAsset(f.studio, { sourceAssetId: f.source.id, contextToken: context.contextToken, imagePath: f.imagePath, summary: '삭제된 원본' }));
  assert.equal(f.store.list('assets').length, 1);
  assert.equal(f.studio.preset(f.studio.project(f.projectId), f.presetId).resultAssetId, null);
});

test('deleting the source while a Codex result is being stored cannot restore it or adopt the late result', async t => {
  const f = await fixture(t), context = await getAssetForEdit(f.studio, { assetId: f.source.id });
  const originalSave = f.studio.saveAsset.bind(f.studio);
  f.studio.saveAsset = async (...args: Parameters<Studio['saveAsset']>) => {
    const saved = await originalSave(...args);
    await f.studio.deleteAsset(f.source.id);
    return saved;
  };
  await assert.rejects(() => importEditedAsset(f.studio, { sourceAssetId: f.source.id, contextToken: context.contextToken, imagePath: f.imagePath, summary: '삭제와 겹친 수정 결과' }));
  assert.equal(f.studio.preset(f.studio.project(f.projectId), f.presetId).resultAssetId, null);
  assert.equal(f.store.list('assets').length, 0);
});

test('Codex edit context uses per-character stylePresetId settings and invalidates contextToken when that style changes', async t => {
  const f = await fixture(t);
  const style = f.store.put('styles', {
    id: 'style-char-v5',
    name: '캐릭터 전용 V5 화풍',
    stylePrompt: 'artist:character-only-style',
    qualityPrompt: 'char-quality',
    suffixPrompt: '',
    negativePrompt: 'char-global-neg',
    generation: { model: 'v5-full', background: 'transparent' },
  });
  f.studio.updateProject(f.projectId, { stylePresetId: style.id });

  const edit = await getAssetForEdit(f.studio, { assetId: f.source.id });
  assert.equal(edit.lockedSettings.stylePrompt, 'artist:character-only-style');
  assert.equal(edit.lockedSettings.model, 'v5-full');
  assert.equal(edit.lockedSettings.background, 'transparent');

  // Mutating the assigned style preset during edit invalidates contextToken so stale edit is archived only
  f.store.put('styles', { ...style, stylePrompt: 'artist:updated-character-style' });
  const imported = await importEditedAsset(f.studio, {
    sourceAssetId: f.source.id,
    contextToken: edit.contextToken,
    imageBase64: editedPng.toString('base64'),
    summary: '화풍 변경 중 도착한 수정본',
  });
  assert.equal(imported.adopted, false);
  assert.equal(imported.stale, true);
  assert.equal(f.studio.preset(f.studio.project(f.projectId), f.presetId).resultAssetId, f.source.id);
});
