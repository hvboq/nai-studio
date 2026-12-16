import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.js';
import { Studio, composePrompt } from '../src/server/studio.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compileCharacterTags, designSourceFingerprint, designStatus, IDENTITY_PARTS, promptContextFingerprint, sourceSheetHash } from '../src/server/design.js';
import { DEFAULT_SETTINGS, type Asset, type Job, type StudioState } from '../src/shared/types.js';
import { CharacterDesignPanel, isOutdatedAsset, resolveDesignSyncStatus, useDesignState } from '../src/ui/DesignPanel.js';
import { ReferenceDialog } from '../src/ui/ReferenceDialog.js';
import { Inspector } from '../src/ui/Inspector.js';
import { mechanicalPlan } from './helpers.js';

async function harness(t: TestContext) {
  const parent = path.resolve(tmpdir());
  const dir = await mkdtemp(path.join(parent, 'nai-design-test-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false,
    generate: async () => { throw new Error('No provider call is allowed in design tests'); },
    subscription: async () => { throw new Error('No subscription call is allowed in design tests'); },
  });
  t.after(async () => {
    await studio.close(); store.close();
    const relative = path.relative(parent, path.resolve(dir));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(path.basename(dir).startsWith('nai-design-test-'));
    await rm(dir, { recursive: true, force: true });
  });
  return { studio, store };
}

test('a new sheet creates named emotion slots, not generic finished expressions', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '과묵한 장교', sheet: '감정을 잘 드러내지 않는 장교.' });
  assert.equal(p.presets.length, 16);
  assert.ok(p.presets.every(preset => preset.key && preset.label));
  assert.ok(p.presets.every(preset => preset.prompt === ''), 'Uninterpreted sheets must not receive ready-to-generate generic prompts');
});

test('generation rejects an unread sheet with no character design tags before creating jobs', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '감정을 잘 드러내지 않는다.' });
  studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'closed mouth' });
  assert.throws(() => studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /외형/);
  assert.equal(store.list('jobs').length, 0);
});

test('generation rejects an empty selected expression even when manual appearance exists', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', characterTags: 'short hair, military uniform' });
  studio.updatePreset(p.id, p.presets[0]!.id, { prompt: '' });
  assert.throws(() => studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /프리셋|감정/);
  assert.equal(store.list('jobs').length, 0);
});

test('a legacy one-emotion tag patch cannot be accepted as a complete AI design', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '감정을 잘 드러내지 않는 장교.' });
  assert.throws(() => studio.saveAgentPlan({ projectId: p.id, characterTags: 'short hair, military uniform', presets: [{ key: 'happy', label: '기쁨', prompt: 'smile' }] }));
  assert.deepEqual(studio.project(p.id), p);
});

test('a complete design compiles identity tags in stable order and keeps user style and images', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '짧은 머리의 과묵한 장교.', negativeTags: 'hat' });
  p.presets[0]!.resultAssetId = 'existing-user-selected-image';
  p.presets[1]!.suppressed = true;
  store.put('projects', p);
  studio.saveSettings({ stylePrompt: '1.2::user style::,  preserved spaces', qualityPrompt: 'user quality' });
  const settings = store.settings;
  const plan = mechanicalPlan(p, store.settings);
  const result = studio.saveAgentPlan(plan);
  assert.deepEqual(store.settings, settings);
  assert.equal(result.negativeTags, 'hat');
  assert.equal(result.characterTags, IDENTITY_PARTS.map(key => plan.design.identity[key].tags).filter(Boolean).join(', '));
  assert.equal(result.characterTags, compileCharacterTags(plan.design));
  assert.deepEqual(result.design?.sourceFacts, plan.design.sourceFacts);
  assert.deepEqual(result.design?.inferences, plan.design.inferences);
  assert.equal(result.design?.sourceSheetHash, sourceSheetHash(p.sheet));
  assert.equal(result.design?.version, 1);
  assert.equal(result.presets[0]!.resultAssetId, 'existing-user-selected-image');
  assert.equal(result.presets[1]!.suppressed, true);
  assert.equal(result.presets.length, p.presets.length);
  assert.ok(result.presets.every(preset => preset.interpretation));
  assert.equal(designStatus(result), 'ready');
});

test('partial emotion plans and disabling unwanted slots are allowed', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  const plan = mechanicalPlan(p);
  const partialSaved = studio.saveAgentPlan({ ...plan, presets: plan.presets.slice(0, 1) });
  assert.equal(partialSaved.presets[0]!.prompt, plan.presets[0]!.prompt);
  assert.equal(designStatus(partialSaved, undefined, [partialSaved.presets[0]!.id]), 'ready');
  const nextPlan = mechanicalPlan(partialSaved);
  const { design: _omittedDesign, ...presetOnlyPlan } = nextPlan;
  const disabledSaved = studio.saveAgentPlan({
    ...presetOnlyPlan,
    presets: [{ ...nextPlan.presets[0]!, enabled: false }],
  });
  assert.equal(disabledSaved.presets[0]!.enabled, false);
  assert.equal(disabledSaved.characterTags, partialSaved.characterTags);
});

test('every identity block and emotion interpretation must be supplied without style overrides', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  const plan = mechanicalPlan(p);
  const noFace = { ...plan, design: { ...plan.design, identity: { ...plan.design.identity, face: { description: '', tags: '' } } } };
  assert.throws(() => studio.saveAgentPlan(noFace));
  const injected = { ...plan, design: { ...plan.design, identity: { ...plan.design.identity, outfit: { description: '군복', tags: 'military uniform, watercolor style' } } } };
  assert.throws(() => studio.saveAgentPlan(injected), /화풍/);
  assert.throws(() => studio.saveAgentPlan({ ...plan, characterTags: 'bypass design' }));
  assert.throws(() => studio.saveAgentPlan({ ...plan, presets: plan.presets.map((preset,index) => index === 0 ? { ...preset, interpretation: '   ' } : preset) }));
  assert.throws(() => studio.saveAgentPlan({ ...plan, presets: plan.presets.map((preset,index) => index === 0 ? { ...preset, prompt: '' } : preset) }));
  assert.deepEqual(studio.project(p.id), p);
});

test('revision and fingerprint guards preserve edits made while an AI was designing', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  const stalePlan = mechanicalPlan(p);
  studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'faint smile', interpretation: '사용자가 직접 정한 작은 웃음.' });
  const manuallyEdited = studio.project(p.id);
  assert.equal(manuallyEdited.revision, p.revision, 'A preset edit should not invalidate unrelated queued presets');
  assert.notEqual(designSourceFingerprint(manuallyEdited), stalePlan.sourceFingerprint);
  assert.throws(() => studio.saveAgentPlan(stalePlan), /설계 중/);
  assert.deepEqual(studio.project(p.id), manuallyEdited);
  const beforeSheetEdit = mechanicalPlan(manuallyEdited);
  studio.updateProject(p.id, { sheet: '같은 장교가 긴 머리를 묶고 있다.' });
  const updatedSheet = studio.project(p.id);
  assert.throws(() => studio.saveAgentPlan(beforeSheetEdit), /설계 중/);
  assert.deepEqual(studio.project(p.id), updatedSheet);
});

test('manual generation remains available but AI generation requires a current complete design', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.', characterTags: 'short hair, military uniform' });
  studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'closed mouth' });
  assert.equal(designStatus(studio.project(p.id)), 'missing');
  assert.throws(() => studio.enqueueAgent({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /설계/);
  assert.equal(store.list('jobs').length, 0);
  assert.equal(studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }).queued, 1);
  const saved = studio.saveAgentPlan(mechanicalPlan(studio.project(p.id)));
  assert.equal(designStatus(saved), 'ready');
  assert.equal(studio.enqueueAgent({ projectIds: [p.id], presetIds: [p.presets[1]!.id] }).queued, 1);
});

test('changed sheets and newly added active emotions mark the stored design outdated', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  const designed = studio.saveAgentPlan(mechanicalPlan(p));
  studio.addPreset(p.id, { key: 'thinking', label: '생각', prompt: 'hand on chin' });
  const added = studio.project(p.id);
  assert.equal(designStatus(added), 'outdated');
  assert.throws(() => studio.enqueueAgent({ projectIds: [p.id] }), /해석하지 않은 감정/);
  const fresh = studio.saveAgentPlan(mechanicalPlan(added));
  assert.equal(fresh.presets.length, 17);
  assert.equal(designStatus(fresh), 'ready');
  studio.updateProject(p.id, { sheet: `${designed.sheet} 그러나 친한 사람에게는 표정이 풍부하다.` });
  assert.equal(designStatus(studio.project(p.id)), 'outdated');
  assert.throws(() => studio.enqueueAgent({ projectIds: [p.id] }), /시트가 바뀌었/);
});

test('fully specified designs need no invented inference or artificial prompt uniqueness', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '모든 외형과 표정은 사용자가 정했다.' });
  const plan = mechanicalPlan(p);
  plan.design.inferences = [];
  plan.design.identity.accessories = { description: '장신구를 착용하지 않는다.', tags: '' };
  // Equal expressions are allowed; mechanical validation must not masquerade as artistic judgment.
  assert.equal(new Set(plan.presets.map(preset => preset.prompt)).size, 1);
  const saved = studio.saveAgentPlan(plan);
  assert.equal(designStatus(saved), 'ready');
  assert.deepEqual(saved.design?.inferences, []);
  assert.ok(!saved.characterTags.endsWith(', '));
});

test('disabled slots may be omitted while additional complete emotions can be designed', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  studio.updatePreset(p.id, p.presets[0]!.id, { enabled: false });
  const current = studio.project(p.id);
  const plan = mechanicalPlan(current);
  plan.presets.push({ key: 'thinking', label: '생각', prompt: 'looking aside, hand on chin', interpretation: '말을 아끼고 시선을 옆으로 돌리며 생각을 정리한다.' });
  const saved = studio.saveAgentPlan(plan);
  assert.equal(saved.presets.find(preset => preset.key === 'neutral')?.enabled, false);
  assert.equal(saved.presets.find(preset => preset.key === 'thinking')?.interpretation, plan.presets.at(-1)!.interpretation);
  assert.equal(designStatus(saved), 'ready');
});

test('character exclusions are optional, update locally, and cannot alter global negative style', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '안경이나 장신구를 착용하지 않는다.', negativeTags: 'hat' });
  studio.saveSettings({ negativePrompt: 'low quality,  user exact negative style' });
  const settings = store.settings;
  const plan = { ...mechanicalPlan(p, store.settings), negativeTags: 'glasses, earrings, necklace' };
  const saved = studio.saveAgentPlan(plan);
  assert.equal(saved.negativeTags, plan.negativeTags);
  assert.deepEqual(store.settings, settings);
  const preserved = studio.saveAgentPlan(mechanicalPlan(saved, store.settings));
  assert.equal(preserved.negativeTags, plan.negativeTags, 'Omitting exclusions must preserve current character exclusions');
  const forbidden = { ...mechanicalPlan(preserved, store.settings), negativeTags: 'glasses, low quality, watercolor style' };
  assert.throws(() => studio.saveAgentPlan(forbidden), /화풍/);
  assert.deepEqual(studio.project(p.id), preserved);
  assert.deepEqual(store.settings, settings);
});

test('a model or prompt-context change while planning rejects the stale plan without mutating the character', async t => {
  const { studio, store } = await harness(t);
  const project = studio.createProject({ name: '모델 전환', sheet: '차분한 성인 여성.' });
  const initial = mechanicalPlan(project, store.settings);
  studio.saveSettings({ model: 'v5-full' });
  assert.throws(() => studio.saveAgentPlan(initial), (error: unknown) => error instanceof Error && 'status' in error && error.status === 409);
  assert.deepEqual(studio.project(project.id), project);
  const afterModelSwitch = mechanicalPlan(project, store.settings);
  studio.saveSettings({ framing: 'cowboy_shot', stylePrompt: 'user changed this while the agent worked' });
  assert.throws(() => studio.saveAgentPlan(afterModelSwitch), /설계 중 모델 또는 생성 설정/);
  assert.deepEqual(studio.project(project.id), project);
  const current = mechanicalPlan(project, store.settings);
  const beforeOperationalChange = promptContextFingerprint(store.settings);
  studio.saveSettings({ delayMs: 3000, exportQuality: 70 });
  assert.equal(promptContextFingerprint(store.settings), beforeOperationalChange, 'Queue delay and export quality do not change prompt authorship');
  const saved = studio.saveAgentPlan(current);
  assert.equal(saved.design?.promptModel, 'v5-full');
  assert.equal(saved.design?.promptPolicyVersion, 1);
  assert.equal(store.list('jobs').length, 0);
});

test('V5 generation keeps tag and prose paragraphs separate, leaves user strings exact, and never inserts design explanations', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full', stylePrompt: '  0.8::artist:user::,  exact spacing', qualityPrompt: '  user quality  ', suffixPrompt: '  last user suffix  ', negativePrompt: '  user negatives  ' });
  const settings = store.settings;
  const project = studio.createProject({ name: '문장 조합', sheet: '차분한 성인 여성.', negativeTags: 'hat' });
  const plan = mechanicalPlan(project, settings);
  const saved = studio.saveAgentPlan(plan);
  const preset = saved.presets[0]!;
  const result = composePrompt(settings, saved, preset);
  assert.equal(result.prompt, `${settings.stylePrompt}, ${settings.qualityPrompt}, ${saved.characterTags}, ${preset.prompt}, upper body, white background\n\n${plan.design.naturalLanguage}\n\n${plan.presets[0]!.naturalLanguage}\n\n${settings.suffixPrompt}`);
  assert.equal(result.negativePrompt, `${settings.negativePrompt}, hat`);
  assert.ok(!result.prompt.includes(plan.design.concept));
  assert.ok(!result.prompt.includes(plan.presets[0]!.interpretation));
  assert.deepEqual(store.settings, settings);
});

test('V5 plans cannot automatically generate after a V4.5 switch, while manual generation excludes the separate prose', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full' });
  const project = studio.createProject({ name: '전환 후 수동 생성', sheet: '차분한 성인 여성.' });
  const saved = studio.saveAgentPlan(mechanicalPlan(project, store.settings));
  assert.equal(designStatus(saved, 'v5-full'), 'ready');
  studio.updatePreset(project.id, saved.presets[0]!.id, { naturalLanguage: '' });
  assert.equal(designStatus(studio.project(project.id), 'v5-full'), 'ready');
  studio.updatePreset(project.id, saved.presets[0]!.id, { naturalLanguage: saved.presets[0]!.naturalLanguage });
  studio.saveSettings({ model: 'v4.5-full' });
  assert.equal(designStatus(saved, 'v4.5-full'), 'outdated');
  assert.throws(() => studio.enqueueAgent({ projectIds: [project.id] }), /모델·프롬프트 작성 기준/);
  assert.equal(store.list('jobs').length, 0);
  studio.enqueue({ projectIds: [project.id], presetIds: [saved.presets[0]!.id] });
  const job = store.list<Job>('jobs')[0]!;
  assert.ok(job.prompt.includes(saved.characterTags));
  assert.ok(!job.prompt.includes(saved.characterNaturalLanguage!));
  assert.ok(!job.prompt.includes(saved.presets[0]!.naturalLanguage!));
});

test('a new tag-only plan clears old AI prose and legacy records require renewed automatic design', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full' });
  const project = studio.createProject({ name: '프롬프트 이관', sheet: '차분한 성인 여성.' });
  const hybrid = studio.saveAgentPlan(mechanicalPlan(project, store.settings));
  const legacy = structuredClone(hybrid);
  delete legacy.design!.promptModel;
  delete legacy.design!.promptPolicyVersion;
  assert.equal(designStatus(legacy), 'outdated');
  studio.saveSettings({ model: 'v4.5-full' });
  const tagsOnlyPlan = mechanicalPlan(hybrid, store.settings);
  tagsOnlyPlan.design.identity.face.tags = '';
  const tagsOnly = studio.saveAgentPlan(tagsOnlyPlan);
  assert.equal(tagsOnly.characterNaturalLanguage, '');
  assert.ok(tagsOnly.presets.every(preset => preset.naturalLanguage === ''));
  assert.equal(tagsOnly.design?.identity.face.description, tagsOnlyPlan.design.identity.face.description, 'A described feature need not invent a tag');
  assert.equal(designStatus(tagsOnly, 'v4.5-full'), 'ready');
});

test('manual natural-language fields remain editable and invalidate a plan read before that edit', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full' });
  const project = studio.createProject({ name: '수동 문장', characterTags: 'brown eyes', characterNaturalLanguage: 'The shirt collar sits beneath her jacket.' });
  const preset = studio.updatePreset(project.id, project.presets[0]!.id, { prompt: 'closed mouth', naturalLanguage: 'Her fingers rest against her sleeve.' });
  const current = studio.project(project.id);
  const plan = mechanicalPlan(current, store.settings);
  studio.updatePreset(project.id, preset.id, { naturalLanguage: 'Her fingers hold the edge of her sleeve.' });
  const edited = studio.project(project.id);
  assert.notEqual(designSourceFingerprint(edited), plan.sourceFingerprint);
  assert.throws(() => studio.saveAgentPlan(plan), /설계 중 시트나 프리셋/);
  assert.deepEqual(studio.project(project.id), edited);
  assert.equal(studio.enqueue({ projectIds: [project.id], presetIds: [preset.id] }).queued, 1);
  assert.ok(store.list<Job>('jobs')[0]!.prompt.includes(edited.presets[0]!.naturalLanguage!));
});

test('detached preset omits shared character tags, natural language, and character negatives while preserving studio style', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full', stylePrompt: 'my-style', qualityPrompt: 'my-quality', negativePrompt: 'global-neg' });
  const project = studio.createProject({
    name: '독립 테스트',
    characterTags: '1girl, black jacket, white shirt',
    characterNaturalLanguage: 'Her dark uniform jacket hangs cleanly.',
    negativeTags: 'char-neg',
  });
  const preset = studio.updatePreset(project.id, project.presets[0]!.id, {
    prompt: '1girl, swimsuit, beach',
    naturalLanguage: 'She stands barefoot on warm sand.',
    negativePrompt: 'preset-neg',
    detachCharacterDesign: true,
  });
  const composed = composePrompt(store.settings, studio.project(project.id), preset);
  assert.ok(composed.prompt.includes('my-style'));
  assert.ok(composed.prompt.includes('1girl, swimsuit, beach'));
  assert.ok(composed.prompt.includes('She stands barefoot on warm sand.'));
  assert.ok(!composed.prompt.includes('black jacket'));
  assert.ok(!composed.prompt.includes('dark uniform jacket'));
  assert.ok(composed.negativePrompt.includes('global-neg'));
  assert.ok(composed.negativePrompt.includes('preset-neg'));
  assert.ok(!composed.negativePrompt.includes('char-neg'));

  // Detached preset can also queue even when characterTags is completely empty
  const emptyChar = studio.createProject({ name: '빈 캐릭터', characterTags: '' });
  const detachedOnly = studio.updatePreset(emptyChar.id, emptyChar.presets[0]!.id, {
    prompt: '1girl, sunset',
    detachCharacterDesign: true,
  });
  assert.equal(studio.enqueue({ projectIds: [emptyChar.id], presetIds: [detachedOnly.id] }).queued, 1);
});

test('isOutdatedAsset does not mark freshly generated detached preset images as outdated', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full', stylePrompt: 'my-style', qualityPrompt: 'my-quality' });
  const project = studio.createProject({
    name: '독립 배지 테스트',
    characterTags: '1girl, black jacket, white shirt',
    characterNaturalLanguage: 'Her dark uniform jacket hangs cleanly.',
  });
  const preset = studio.updatePreset(project.id, project.presets[0]!.id, {
    prompt: '1girl, swimsuit, beach',
    naturalLanguage: 'She stands barefoot on warm sand.',
    detachCharacterDesign: true,
  });
  const latestProject = studio.project(project.id);
  const composed = composePrompt(store.settings, latestProject, preset);
  const asset: Asset = {
    id: 'asset-detached-1',
    projectId: latestProject.id,
    presetId: preset.id,
    filename: 'neutral.png',
    mime: 'image/png',
    width: 832,
    height: 1216,
    size: 1024,
    createdAt: new Date().toISOString(),
    kind: 'generated',
    url: '/assets-store/asset-detached-1.png',
    generation: { prompt: composed.prompt, negativePrompt: composed.negativePrompt, seed: 1, settings: store.settings },
  };
  assert.equal(isOutdatedAsset(asset, latestProject, preset), false);

  // Changing the detached preset's own prompt DOES make it outdated
  const editedPreset = { ...preset, prompt: '1girl, sundress, park' };
  assert.equal(isOutdatedAsset(asset, latestProject, editedPreset), true);

  // Non-detached preset still flags outdated when characterTags changed
  const normalPreset = { ...preset, detachCharacterDesign: false };
  assert.equal(isOutdatedAsset(asset, latestProject, normalPreset), true);
});

test('ReferenceDialog and Inspector resolve per-character stylePresetId settings instead of global defaults', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v4.5-full', background: 'white', width: 832, height: 1216, allowAnlas: false });
  const style = store.put('styles', {
    id: 'style-char-v5-ui',
    name: 'V5 전용 화풍',
    stylePrompt: 'artist:v5',
    qualityPrompt: '',
    suffixPrompt: '',
    negativePrompt: '',
    generation: { model: 'v5-full', background: 'ai', width: 1024, height: 1024, allowAnlas: true },
  });
  const created = studio.createProject({ name: '화풍 UI 테스트', characterTags: '1girl' });
  const project = studio.updateProject(created.id, { stylePresetId: style.id });
  const preset = project.presets[0]!;
  const state: StudioState = { ...store.state(), settings: { ...DEFAULT_SETTINGS, model: 'v4.5-full', background: 'white', width: 832, height: 1216, allowAnlas: false } };

  const refHtml = renderToStaticMarkup(React.createElement(ReferenceDialog, {
    project, state, refresh: async () => {}, onClose: () => {},
  }));
  assert.ok(refHtml.includes('V5 full'), 'ReferenceDialog should display the character style preset model (V5 full)');
  assert.equal(refHtml.includes('V4.5 full'), false);

  const inspectorHtml = renderToStaticMarkup(React.createElement(Inspector, {
    project, preset, state, refresh: async () => {},
    onRequestGenerate: async () => {}, onOpenReferences: () => {}, onOpenRollback: () => {},
    onEdit: () => {}, onPresetDeleted: () => {}, onClose: () => {},
  }));
  assert.ok(inspectorHtml.includes('추천 기본 (1024×1024)'), 'Inspector PresetForm should display effective character style dimensions');
  assert.ok(inspectorHtml.includes('고해상도 허용됨'), 'Inspector PresetForm should reflect effective allowAnlas');
  assert.ok(inspectorHtml.includes('AI 지정’으로 설정되어 있어요'), 'Inspector PresetForm should reflect effective AI background mode');
});

test('DesignPanel useDesignState treats valid V5 designs without naturalLanguage as ready, matching server designStatus', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full' });
  const created = studio.createProject({ name: 'V5 태그전용', sheet: '은발 단발의 차분한 성인 여성.' });
  const plan = mechanicalPlan(created, store.settings);
  delete plan.design.naturalLanguage;
  for (const preset of plan.presets) delete preset.naturalLanguage;
  const saved = studio.saveAgentPlan(plan);

  assert.equal(designStatus(saved, 'v5-full'), 'ready', 'server designStatus accepts V5 design without optional naturalLanguage');

  // Execute useDesignState's initial state + effect to verify UI matches server designStatus
  const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const prevDispatcher = internals.H;
  let currentStatus: unknown;
  let effectCallback: (() => void | (() => void)) | undefined;
  internals.H = {
    useState: (init: unknown) => {
      currentStatus = typeof init === 'function' ? (init as () => unknown)() : init;
      return [currentStatus, (next: unknown) => { currentStatus = typeof next === 'function' ? (next as (prev: unknown) => unknown)(currentStatus) : next; }];
    },
    useEffect: (fn: () => void | (() => void)) => { effectCallback = fn; },
  };
  let cleanup: void | (() => void) = undefined;
  try {
    useDesignState(saved, 'v5-full');
    cleanup = effectCallback?.();
    await new Promise(resolve => setTimeout(resolve, 25));
  } finally {
    cleanup?.();
    internals.H = prevDispatcher;
  }

  assert.equal(currentStatus, 'ready', 'UI useDesignState must report ready for valid V5 tag-only design');
  assert.equal(resolveDesignSyncStatus(saved, 'v5-full'), 'checking');
  assert.equal(resolveDesignSyncStatus(saved, 'v4.5-full'), 'outdated');

  // CharacterDesignPanel should not mark valid V5 tag-only design outdated, while model mismatch is marked outdated
  const validHtml = renderToStaticMarkup(React.createElement(CharacterDesignPanel, { project: saved, model: 'v5-full' }));
  assert.equal(validHtml.includes('모델별 프롬프트 갱신 필요'), false);
  const mismatchHtml = renderToStaticMarkup(React.createElement(CharacterDesignPanel, { project: saved, model: 'v4.5-full' }));
  assert.ok(mismatchHtml.includes('모델별 프롬프트 갱신 필요'));
});
