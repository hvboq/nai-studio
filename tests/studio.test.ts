import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { NovelAIError } from '../src/server/novelai.js';
import { styleGenerationSchema } from '../src/server/validation.js';
import type { Asset, Job, Project } from '../src/shared/types.js';
import { mechanicalPlan } from './helpers.js';

const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#ff9dc8' } }).png().toBuffer();
const editedPng = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#704455' } }).png().toBuffer();
const ready = { active: true, tier: 3, quota: 20, unavailable: false, anlas: 100 };
type Dependencies = NonNullable<ConstructorParameters<typeof Studio>[1]>;
async function harness(t: TestContext, dependencies: Dependencies = {}) {
  const parent = path.resolve(tmpdir());
  const dir = await mkdtemp(path.join(parent, 'nai-studio-test-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const options: Dependencies = {
    generate: async () => ({ buffer: png, mime: 'image/png' }),
    subscription: async () => ({ ...ready }),
    ...dependencies, startWorker: false,
  };
  const fixture = { dir, key, store, studio: new Studio(store, options), options };
  t.after(async () => {
    await fixture.studio.close();
    fixture.store.close();
    const resolved = path.resolve(fixture.dir), relative = path.relative(parent, resolved);
    // Native Node cleanup, constrained to the exact temporary directory made above.
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(path.basename(resolved).startsWith('nai-studio-test-'));
    await rm(resolved, { recursive: true, force: true });
  });
  return fixture;
}
function project(studio: Studio, name = '미나'): Project {
  const p=studio.createProject({ name, sheet: '분홍 머리와 녹색 눈. 차분한 성격.', characterTags: 'pink hair, green eyes' });
  // Queue and race tests explicitly seed manually authored presets; creation alone is unplanned.
  for(const preset of p.presets)studio.updatePreset(p.id,preset.id,{prompt:'closed mouth, relaxed'});
  return studio.project(p.id);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

test('100 manually authored characters produce 1600 ordered jobs and repeated enqueue never duplicates pending work', async t => {
  const { store, studio } = await harness(t);
  const characters = Array.from({ length: 100 }, (_, i) => project(studio, `캐릭터 ${i + 1}`));
  const first = studio.enqueue({ projectIds: characters.map(p => p.id) });
  assert.equal(first.queued, 1600);
  const jobs = store.list<Job>('jobs');
  assert.equal(jobs.length, 1600);
  for (let i = 0; i < 100; i++) {
    const group = jobs.slice(i * 16, i * 16 + 16);
    assert.ok(group.every(job => job.projectId === characters[i]!.id));
    assert.deepEqual(group.map(job => job.presetId), characters[i]!.presets.map(p => p.id));
  }
  assert.equal(new Set(jobs.map(job => `${job.projectId}/${job.presetId}`)).size, 1600);
  assert.equal(studio.enqueue({}).queued, 0);
  assert.equal(studio.enqueue({ force: true }).queued, 0);
  assert.equal(store.list<Job>('jobs').length, 1600);
});

test('repeated character IDs within a single request cannot duplicate generated work', async t => {
  const { store, studio } = await harness(t);
  const p = project(studio);
  const result = studio.enqueue({ projectIds: [p.id, p.id] });
  assert.equal(result.queued, 16);
  assert.equal(store.list<Job>('jobs').length, 16);
});

test('an agent plan preserves global style verbatim and rejects extra fields or style injection atomically', async t => {
  const { store, studio } = await harness(t);
  studio.saveSettings({
    stylePrompt: '0.8::artist:example::,  deliberate  spacing',
    qualityPrompt: 'my exact quality text', suffixPrompt: 'last, literal suffix', negativePrompt: 'my negative style',
  });
  const beforeSettings = store.settings;
  const p = project(studio);
  const plan = mechanicalPlan(p, store.settings);
  const applied = studio.saveAgentPlan(plan);
  assert.match(applied.characterTags, /pink hair/u);
  assert.match(applied.characterTags, /black jacket, white shirt/u);
  assert.ok(applied.presets.every(preset=>preset.interpretation));
  assert.deepEqual(store.settings, beforeSettings);
  const beforeProject = studio.project(p.id);
  const currentPlan=mechanicalPlan(beforeProject, store.settings);
  assert.throws(() => studio.saveAgentPlan({ ...currentPlan, stylePrompt: 'replace globally' }));
  assert.throws(() => studio.saveAgentPlan({ ...currentPlan, settings: { model: 'v5-full' } }));
  const injected=structuredClone(currentPlan);injected.design.identity.hair.tags='pink hair, artist:injected';
  assert.throws(() => studio.saveAgentPlan(injected));
  assert.throws(() => studio.saveAgentPlan({ ...currentPlan, presets: currentPlan.presets.map((p,i)=>i===0?{...p,prompt:'smile, watercolor style'}:p) }));
  assert.throws(() => studio.saveAgentPlan({ ...currentPlan, presets: currentPlan.presets.map((p,i)=>i===0?{...p,negativePrompt:'low quality'}:p) }));
  assert.deepEqual(store.settings, beforeSettings);
  assert.deepEqual(studio.project(p.id), beforeProject);
});

test('completed presets are skipped by subsequent batches while unfinished presets remain selectable', async t => {
  const { store, studio } = await harness(t);
  store.addAccount('계정 A', 'unit-test-account-A');
  const p = project(studio), preset = p.presets[0]!;
  studio.enqueue({ projectIds: [p.id], presetIds: [preset.id] });
  await studio.tick();
  const completed = store.list<Job>('jobs')[0]!;
  assert.equal(completed.status, 'completed');
  assert.ok(studio.project(p.id).presets[0]!.resultAssetId);
  assert.equal(studio.enqueue({ projectIds: [p.id], presetIds: [preset.id] }).queued, 0);
  assert.equal(studio.enqueue({ projectIds: [p.id] }).queued, 15);
  assert.equal(store.list<Job>('jobs').filter(j => j.presetId === preset.id).length, 1);
});

test('deleting a selected image suppresses that preset and queued regeneration cannot resurrect it', async t => {
  let calls = 0;
  const { store, studio } = await harness(t, { generate: async () => { calls++; return { buffer: png, mime: 'image/png' }; } });
  store.addAccount('계정 A', 'unit-test-account-A');
  const p = project(studio), preset = p.presets[0]!;
  const asset = await studio.saveAsset(p.id, preset.id, png, 'imported', 'portrait.png');
  studio.enqueue({ projectIds: [p.id], presetIds: [preset.id], force: true });
  await studio.deleteAsset(asset.id);
  studio.resume();
  await studio.tick();
  assert.equal(calls, 0);
  assert.equal(store.list<Job>('jobs')[0]!.status, 'cancelled');
  const current = studio.project(p.id).presets[0]!;
  assert.equal(current.resultAssetId, null);
  assert.equal(current.suppressed, true);
  assert.equal(studio.enqueue({ projectIds: [p.id], presetIds: [preset.id] }).queued, 0);
  assert.equal(store.get<Asset>('assets', asset.id), undefined);
  assert.equal(studio.enqueue({ projectIds: [p.id], presetIds: [preset.id], force: true }).queued, 1);
  assert.equal(studio.project(p.id).presets[0]!.suppressed, false);
});

test('a manual edit during generation stays selected and the arriving older result becomes stale history', async t => {
  const entered = deferred<void>(), response = deferred<{ buffer: Buffer; mime: string }>();
  const { store, studio } = await harness(t, { generate: async () => { entered.resolve(); return response.promise; } });
  store.addAccount('계정 A', 'unit-test-account-A');
  const p = project(studio), preset = p.presets[0]!;
  studio.enqueue({ projectIds: [p.id], presetIds: [preset.id] });
  const tick = studio.tick();
  await entered.promise;
  let manual!: Asset;
  try { manual = await studio.saveAsset(p.id, preset.id, editedPng, 'edited', 'edited.png'); }
  finally { response.resolve({ buffer: png, mime: 'image/png' }); await tick; }
  assert.equal(studio.project(p.id).presets[0]!.resultAssetId, manual.id);
  const result = store.list<Asset>('assets').find(a => a.kind === 'generated');
  assert.ok(result);
  assert.equal(result.stale, true);
  assert.equal(store.list<Job>('jobs')[0]!.status, 'completed');
  assert.equal(store.list<Job>('jobs')[0]!.assetId, result.id);
});

test('a manual edit during the final generated-asset save is also protected from overwrite', async t => {
  const saving = deferred<void>(), continueSave = deferred<void>();
  const { store, studio } = await harness(t);
  store.addAccount('계정 A', 'unit-test-account-A');
  const p = project(studio), preset = p.presets[0]!;
  const originalSave = studio.saveAsset.bind(studio);
  t.mock.method(studio, 'saveAsset', async (...args: Parameters<Studio['saveAsset']>) => {
    if (args[3] === 'generated') { saving.resolve(); await continueSave.promise; }
    return originalSave(...args);
  });
  studio.enqueue({ projectIds: [p.id], presetIds: [preset.id] });
  const tick = studio.tick();
  await saving.promise;
  let manual!: Asset;
  try { manual = await originalSave(p.id, preset.id, editedPng, 'edited', 'latest-edit.png'); }
  finally { continueSave.resolve(); await tick; }
  assert.equal(studio.project(p.id).presets[0]!.resultAssetId, manual.id);
  assert.equal(store.list<Asset>('assets').find(a => a.kind === 'generated')?.stale, true);
});

test('reopening the database pauses the queue and marks in-flight work uncertain without retrying', async t => {
  let calls = 0;
  const f = await harness(t, { generate: async () => { calls++; return { buffer: png, mime: 'image/png' }; } });
  const p = project(f.studio);
  f.studio.enqueue({ projectIds: [p.id], presetIds: p.presets.slice(0, 2).map(x => x.id) });
  const [running, queued] = f.store.list<Job>('jobs');
  f.store.put('jobs', { ...running!, status: 'running', startedAt: new Date().toISOString() });
  f.store.paused = false;
  await f.studio.close(); f.store.close();
  f.store = new Store(f.dir, f.key);
  f.studio = new Studio(f.store, f.options);
  assert.equal(f.store.paused, true);
  assert.equal(f.store.get<Job>('jobs', running!.id)?.status, 'uncertain');
  assert.equal(f.store.get<Job>('jobs', queued!.id)?.status, 'queued');
  await f.studio.tick();
  assert.equal(calls, 0);
});

test('known exhausted V5 allocation selects a separate ready account before sending the image', async t => {
  const sent: string[] = [];
  const { store, studio } = await harness(t, {
    subscription: async token => token.endsWith('-A') ? { ...ready, quota: 0, unavailable: true } : { ...ready },
    generate: async request => { sent.push(request.token); return { buffer: png, mime: 'image/png' }; },
  });
  store.addAccount('계정 A', 'unit-test-account-A');
  const b = store.addAccount('계정 B', 'unit-test-account-B');
  studio.saveSettings({ model: 'v5-full', autoSwitchAccounts: true });
  const p = project(studio);
  studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] });
  await studio.tick();
  assert.deepEqual(sent, ['unit-test-account-B']);
  assert.equal(store.meta('activeAccountId'), b.id);
  assert.equal(store.list<Job>('jobs')[0]!.status, 'completed');
});

test('definite generation quota failure rotates on the next dispatch without creating another job', async t => {
  const sent: string[] = [];
  const { store, studio } = await harness(t, { generate: async request => {
    sent.push(request.token);
    if (request.token.endsWith('-A')) throw new NovelAIError('quota', '할당량 소진');
    return { buffer: png, mime: 'image/png' };
  } });
  store.addAccount('계정 A', 'unit-test-account-A');
  const b = store.addAccount('계정 B', 'unit-test-account-B');
  studio.saveSettings({ model: 'v5-full', autoSwitchAccounts: true });
  const p = project(studio);
  studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] });
  await studio.tick();
  assert.equal(store.list<Job>('jobs')[0]!.status, 'queued');
  assert.equal(store.meta('activeAccountId'), b.id);
  studio.resume(); await studio.tick();
  assert.deepEqual(sent, ['unit-test-account-A', 'unit-test-account-B']);
  assert.equal(store.list<Job>('jobs').length, 1);
  assert.equal(store.list<Job>('jobs')[0]!.status, 'completed');
});

for (const errorKind of ['rate_limit', 'uncertain'] as const) {
  test(`${errorKind} stops dispatch and never automatically repeats on another account`, async t => {
    const sent: string[] = [];
    const { store, studio } = await harness(t, { generate: async request => {
      sent.push(request.token); throw new NovelAIError(errorKind, '검증용 오류');
    } });
    const a = store.addAccount('계정 A', 'unit-test-account-A');
    store.addAccount('계정 B', 'unit-test-account-B');
    studio.saveSettings({ model: 'v5-full', autoSwitchAccounts: true });
    const p = project(studio);
    studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] });
    await studio.tick();
    await studio.tick(); await studio.tick();
    assert.deepEqual(sent, ['unit-test-account-A']);
    assert.equal(store.meta('activeAccountId'), a.id);
    assert.equal(store.paused, true);
    assert.equal(store.list<Job>('jobs')[0]!.status, errorKind === 'uncertain' ? 'uncertain' : 'waiting');
    if (errorKind === 'uncertain') {
      studio.resume(); await studio.tick();
      assert.deepEqual(sent, ['unit-test-account-A']);
    }
  });
}

test('all exhausted accounts leave one resumable waiting job and no generation attempt', async t => {
  let calls = 0;
  const { store, studio } = await harness(t, {
    subscription: async () => ({ ...ready, quota: 0, unavailable: true }),
    generate: async () => { calls++; return { buffer: png, mime: 'image/png' }; },
  });
  store.addAccount('계정 A', 'unit-test-account-A'); store.addAccount('계정 B', 'unit-test-account-B');
  studio.saveSettings({ model: 'v5-full' });
  const p = project(studio);
  studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] });
  await studio.tick();
  assert.equal(calls, 0);
  assert.equal(store.paused, true);
  assert.equal(store.list<Job>('jobs')[0]!.status, 'waiting');
  assert.equal(store.list<Job>('jobs').length, 1);
});

test('API tokens are encrypted at rest and omitted from all public state', async t => {
  const { store, dir } = await harness(t);
  const token = `private-secret-token-${randomUUID()}`;
  const account = store.addAccount('암호화 테스트', token);
  assert.equal(store.token(account.id), token);
  assert.equal(JSON.stringify(account).includes(token), false);
  assert.equal(JSON.stringify(store.state()).includes(token), false);
  assert.equal(JSON.stringify(store.state()).includes('encryptedToken'), false);
  const raw = store.db.prepare('SELECT value FROM accounts WHERE id=?').get(account.id) as { value: string };
  assert.equal(raw.value.includes(token), false);
  assert.ok(JSON.parse(raw.value).encryptedToken);
  store.db.exec('PRAGMA wal_checkpoint(FULL)');
  for (const filename of (await readdir(dir)).filter(name => name.startsWith('studio.sqlite'))) {
    assert.equal((await readFile(path.join(dir, filename))).includes(Buffer.from(token)), false, `${filename} contains plaintext token`);
  }
  assert.throws(() => store.addAccount('중복', token));
});

test('partial saveSettings and styleGenerationSchema preserve boolean and numeric fields that have schema defaults', async t => {
  const { store, studio } = await harness(t);
  studio.saveSettings({ allowAiStyleEdit: true, allowMcpAgentCall: true, cfgRescale: 0.25 });
  const updated = studio.saveSettings({ stylePrompt: 'new artist style' });
  assert.equal(updated.allowAiStyleEdit, true);
  assert.equal(updated.allowMcpAgentCall, true);
  assert.equal(updated.cfgRescale, 0.25);
  assert.equal(store.settings.allowAiStyleEdit, true);
  assert.equal(store.settings.allowMcpAgentCall, true);
  assert.equal(store.settings.cfgRescale, 0.25);
  assert.deepEqual(styleGenerationSchema.parse({ model: 'v5-full' }), { model: 'v5-full' });
});

test('rolling back a project during active generation cancels removed-preset jobs and never leaves them stuck running', async t => {
  let releaseGenerate!: () => void;
  let startedGenerate!: () => void;
  const generateStarted = new Promise<void>(resolve => { startedGenerate = resolve; });
  const generateDone = new Promise<void>(resolve => { releaseGenerate = resolve; });
  const { store, studio } = await harness(t, {
    generate: async () => {
      startedGenerate();
      await generateDone;
      return { buffer: png, mime: 'image/png' };
    },
  });
  store.addAccount('Opus', 'unit-test-rollback-token');
  const p = project(studio);
  const snap = studio.createProjectCheckpoint(p.id, { label: 'before custom preset' });
  const extra = studio.addPreset(p.id, { key: 'extra_pose', label: '추가 포즈', prompt: 'peace sign' });
  studio.enqueue({ projectIds: [p.id], presetIds: [extra.id] });

  const runningTick = studio.tick();
  await generateStarted;
  assert.equal(store.list<Job>('jobs')[0]!.status, 'running');

  // Rollback removes `extra_pose` while its generation is still in flight
  studio.rollbackProject(p.id, { snapshotId: snap.id });
  releaseGenerate();
  await runningTick;

  const finalJob = store.list<Job>('jobs')[0]!;
  assert.equal(finalJob.status, 'cancelled');
  assert.ok(finalJob.completedAt);

  // Also test the direct tick() guard if a preset disappears mid-generation without pre-cancellation
  let releaseDirect!: () => void;
  let startedDirect!: () => void;
  const directStarted = new Promise<void>(resolve => { startedDirect = resolve; });
  const directDone = new Promise<void>(resolve => { releaseDirect = resolve; });
  const direct = await harness(t, {
    generate: async () => {
      startedDirect();
      await directDone;
      return { buffer: png, mime: 'image/png' };
    },
  });
  direct.store.addAccount('Opus', 'unit-test-direct-token');
  const dp = project(direct.studio);
  const extra2 = direct.studio.addPreset(dp.id, { key: 'vanish_pose', label: '사라질 포즈', prompt: 'wave' });
  direct.studio.enqueue({ projectIds: [dp.id], presetIds: [extra2.id] });
  const tick2 = direct.studio.tick();
  await directStarted;
  // Simulate preset disappearing directly from stored project mid-flight
  const storedProj = direct.studio.project(dp.id);
  direct.store.put('projects', { ...storedProj, presets: storedProj.presets.filter(x => x.id !== extra2.id) });
  releaseDirect();
  await tick2;
  assert.equal(direct.store.list<Job>('jobs')[0]!.status, 'cancelled');
  assert.ok(direct.store.list<Job>('jobs')[0]!.completedAt);
});

test('quota rotation marks the job actual failed account exhausted even if activeAccountId changed mid-generation', async t => {
  let releaseGenerate!: () => void;
  let startedGenerate!: () => void;
  const generateStarted = new Promise<void>(resolve => { startedGenerate = resolve; });
  const generateDone = new Promise<void>(resolve => { releaseGenerate = resolve; });
  const { store, studio } = await harness(t, {
    generate: async () => {
      startedGenerate();
      await generateDone;
      throw new NovelAIError('quota', '할당량 소진', 402);
    },
  });
  const a = store.addAccount('계정 A', 'unit-test-quota-A');
  const b = store.addAccount('계정 B', 'unit-test-quota-B');
  studio.saveSettings({ model: 'v5-full', autoSwitchAccounts: true });
  const p = project(studio);
  studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] });

  const runningTick = studio.tick();
  await generateStarted;
  // User manually switches activeAccountId to Account B while Account A is generating
  store.setMeta('activeAccountId', b.id);
  releaseGenerate();
  await runningTick;

  const accounts = store.accounts();
  const accA = accounts.find(x => x.id === a.id)!;
  const accB = accounts.find(x => x.id === b.id)!;
  assert.equal(accA.status, 'exhausted', 'Account A actually failed with quota and must be marked exhausted');
  assert.equal(accA.unavailable, true);
  assert.notEqual(accB.status, 'exhausted', 'Account B did not fail and must not be poisoned as exhausted');
  assert.equal(store.meta('activeAccountId'), b.id);
  assert.equal(store.list<Job>('jobs')[0]!.status, 'queued');
});

test('deleting an active reference asset invalidates queued jobs cleanly instead of trapping the queue in waiting', async t => {
  const { store, studio } = await harness(t);
  store.addAccount('Opus', 'unit-test-ref-del-token');
  const p = project(studio);
  const refAsset = await studio.saveAsset(p.id, null, png, 'reference', 'ref.png', false);
  studio.updateProject(p.id, {
    references: [{ assetId: refAsset.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }],
  });
  studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id], confirmReferenceAnlas: true });
  await studio.deleteAsset(refAsset.id);

  await studio.tick();
  const job = store.list<Job>('jobs')[0]!;
  assert.equal(job.status, 'failed');
  assert.equal(store.paused, false);
});

test('addReferencesFromAssets cleans up created assets on partial failure and enforces the 16-reference cap under concurrency', async t => {
  const { store, studio } = await harness(t);
  const p = project(studio);
  const src1 = await studio.saveAsset(p.id, p.presets[0]!.id, png, 'generated', 'src1.png', true);
  const src2 = await studio.saveAsset(p.id, p.presets[1]!.id, png, 'generated', 'src2.png', true);

  // Case 1: Delete src2's file on disk so copying [src1, src2] fails on the second item -> src1's newly copied reference asset must not leak!
  await rm(studio.assetPath(src2.id));
  const assetsBeforeFail = store.list<Asset>('assets').length;
  const filesBeforeFail = (await readdir(store.assetsDir)).length;
  await assert.rejects(() => studio.addReferencesFromAssets(p.id, { assetIds: [src1.id, src2.id] }));
  assert.equal(store.list<Asset>('assets').length, assetsBeforeFail, 'partial failure must not leak copied reference asset rows');
  assert.equal((await readdir(store.assetsDir)).length, filesBeforeFail, 'partial failure must not leak copied reference files on disk');

  // Case 2: Concurrent addReferencesFromAssets calls must never exceed the 16-reference cap
  const extras: Asset[] = [];
  for (let i = 0; i < 10; i++) {
    extras.push(await studio.saveAsset(p.id, null, png, 'imported', `seed-${i}.png`, false));
  }
  await studio.addReferencesFromAssets(p.id, { assetIds: extras.slice(0, 10).map(a => a.id) });
  assert.equal(studio.project(p.id).references.length, 10);

  const countBeforeRace = store.list<Asset>('assets').length;
  const filesBeforeRace = (await readdir(store.assetsDir)).length;
  const results = await Promise.allSettled([
    studio.addReferencesFromAssets(p.id, { assetIds: extras.slice(0, 4).map(a => a.id) }),
    studio.addReferencesFromAssets(p.id, { assetIds: extras.slice(4, 8).map(a => a.id) }),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, 'only one concurrent 4-ref add may succeed from 10 refs');
  assert.equal(results.filter(r => r.status === 'rejected').length, 1, 'second concurrent add exceeding 16 refs must reject');
  assert.equal(studio.project(p.id).references.length, 14, 'project.references must never exceed 16');
  assert.equal(store.list<Asset>('assets').length, countBeforeRace + 4, 'rejected concurrent call must not leak reference asset rows');
  assert.equal((await readdir(store.assetsDir)).length, filesBeforeRace + 4, 'rejected concurrent call must not leak reference files on disk');
});
