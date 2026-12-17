import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Store } from '../src/server/store.js';
import { buildDesignBrief, BUILTIN_WORKFLOW_MODULE_ID, DEFAULT_GUIDE_MODULES, DESIGN_WORKFLOW } from '../src/server/design-workflow.js';
import { Studio } from '../src/server/studio.js';
import { createApp } from '../src/server/index.js';
import { getAssetForEdit } from '../src/server/codex-repair.js';
import { makeCodexRepairRequest } from '../src/shared/codex-request.js';
import { FolderDialog } from '../src/ui/FolderDialogs.js';
import { Button } from '../src/ui/components.js';
import { isNewerVersion, normalizeGithubRepo } from '../src/server/updater.js';
import { mechanicalPlan } from './helpers.js';
import sharp from 'sharp';
import type { Asset, GuideModule, Job, ProjectFolder, StylePreset } from '../src/shared/types.js';

test('default guide modules seed, edit, toggle, and flow into get_design_brief', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-modules-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const project = studio.createProject({ name: '테스트 캐릭터', sheet: '검은 머리, 차분한 성격' });

    const seeded = store.list<GuideModule>('modules');
    assert.equal(seeded.length, DEFAULT_GUIDE_MODULES.length);
    assert.ok(seeded.some(m => m.id === BUILTIN_WORKFLOW_MODULE_ID && m.builtin && m.enabled));

    // Edit built-in workflow module
    const wf = store.get<GuideModule>('modules', BUILTIN_WORKFLOW_MODULE_ID)!;
    store.put<GuideModule>('modules', { ...wf, content: 'CUSTOM_WORKFLOW_RULE' });

    // Add enabled custom lorebook module + disabled module
    const ts = new Date().toISOString();
    store.put<GuideModule>('modules', {
      id: 'custom-pose-guide',
      name: '구도·태그 가이드',
      description: '특수 구도 태그 조합',
      content: 'Use specific_tag_a, specific_tag_b for pose X.',
      enabled: true,
      builtin: false,
      createdAt: ts,
      updatedAt: ts,
    });
    store.put<GuideModule>('modules', {
      id: 'custom-disabled',
      name: '비활성 모듈',
      description: '',
      content: 'SHOULD_NOT_APPEAR',
      enabled: false,
      builtin: false,
      createdAt: ts,
      updatedAt: ts,
    });

    const brief = buildDesignBrief(project, store.settings, store.list<GuideModule>('modules'));
    assert.ok(brief.instructions.startsWith('CUSTOM_WORKFLOW_RULE'));
    assert.ok(brief.instructions.includes('read_module'));
    // On-demand: availableModules exposes ONLY enabled modules' id/name/description without preloading content
    const listedMod = brief.availableModules.find(m => m.id === 'custom-pose-guide');
    assert.ok(listedMod);
    assert.equal('content' in listedMod, false);
    assert.ok(!brief.availableModules.some(m => m.id === 'custom-disabled'));

    // list_modules / read_module allow ON modules (by id or name) and strictly block OFF modules
    const onList = studio.listEnabledModules();
    assert.ok(onList.some(m => m.id === 'custom-pose-guide'));
    assert.ok(!onList.some(m => m.id === 'custom-disabled'));
    const readById = studio.readEnabledModule({ moduleId: 'custom-pose-guide' });
    assert.ok(readById.content.includes('specific_tag_a'));
    const readByName = studio.readEnabledModule({ moduleId: '구도·태그 가이드' });
    assert.equal(readByName.id, 'custom-pose-guide');
    assert.throws(() => studio.readEnabledModule({ moduleId: 'custom-disabled' }), /비활성화\(OFF\)/);
    assert.throws(() => studio.readEnabledModule({ moduleId: '비활성 모듈' }), /비활성화\(OFF\)/);

    // Resetting built-in restores DESIGN_WORKFLOW
    const def = DEFAULT_GUIDE_MODULES.find(m => m.id === BUILTIN_WORKFLOW_MODULE_ID)!;
    store.put<GuideModule>('modules', { ...def, createdAt: ts, updatedAt: ts });
    const resetBrief = buildDesignBrief(project, store.settings, store.list<GuideModule>('modules'));
    assert.ok(resetBrief.instructions.startsWith(DESIGN_WORKFLOW));

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('per-preset framing, free-budget resolution, user-only seed, and updater version checks', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-preset-cfg-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const project = studio.createProject({ name: '프리셋 개별 설정', sheet: '차분한 성인 여성' });

    // Lock seed on first preset via user-only setPresetSeed
    studio.setPresetSeed({ projectId: project.id, presetKey: 'neutral', seed: 777777 });

    const current = studio.project(project.id);
    const plan = mechanicalPlan(current, store.settings);
    plan.presets[0] = { ...plan.presets[0]!, framing: 'from above, close-up', width: 1216, height: 832 };
    plan.presets[1] = { ...plan.presets[1]!, framing: 'full body, dutch angle', width: 1024, height: 1024 };

    // Reject AI attempting to inject seed into apply_character_plan
    assert.throws(() => studio.saveAgentPlan({ ...plan, presets: plan.presets.map((p, i) => i === 0 ? { ...p, seed: 123 } : p) }));

    // Reject AI attempting paid/oversized resolution (> 1024*1024) when allowAnlas is false
    const oversized = structuredClone(plan);
    oversized.presets[0] = { ...oversized.presets[0]!, width: 1024, height: 1536 };
    assert.throws(() => studio.saveAgentPlan(oversized), /무료 할당량 범위/);

    // Valid plan saves custom framing & dimensions while preserving user seed
    const saved = studio.saveAgentPlan(plan);
    assert.equal(saved.presets[0]!.seed, 777777);
    assert.equal(saved.presets[0]!.width, 1216);
    assert.equal(saved.presets[0]!.height, 832);
    assert.equal(saved.presets[0]!.framing, 'from above, close-up');

    // When allowAnlas is enabled in settings, > 1MP resolutions (e.g. 1024x1536) are permitted
    studio.saveSettings({ allowAnlas: true });
    const highResPlan = mechanicalPlan(studio.project(project.id), store.settings);
    highResPlan.presets[0] = { ...highResPlan.presets[0]!, framing: 'from above, close-up', width: 1216, height: 832 };
    highResPlan.presets[1] = { ...highResPlan.presets[1]!, framing: 'full body, dutch angle', width: 1024, height: 1536 };
    const savedHighRes = studio.saveAgentPlan(highResPlan);
    assert.equal(savedHighRes.presets[1]!.width, 1024);
    assert.equal(savedHighRes.presets[1]!.height, 1536);

    studio.enqueue({ projectIds: [savedHighRes.id], presetIds: [savedHighRes.presets[0]!.id, savedHighRes.presets[1]!.id] });
    const jobs = store.list<Job>('jobs');
    assert.equal(jobs[0]!.seed, 777777);
    assert.equal(jobs[0]!.settings.width, 1216);
    assert.equal(jobs[0]!.settings.height, 832);
    assert.match(jobs[0]!.prompt, /from above, close-up/);
    assert.equal(jobs[1]!.settings.width, 1024);
    assert.equal(jobs[1]!.settings.height, 1536);
    assert.match(jobs[1]!.prompt, /full body, dutch angle/);

    assert.equal(normalizeGithubRepo('https://github.com/example/nai-studio.git'), 'example/nai-studio');
    assert.equal(isNewerVersion('0.3.0', 'v0.3.1'), true);
    assert.equal(isNewerVersion('0.3.0', '0.3.0'), false);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('style presets store and restore generation settings together with style prompts', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-style-gen-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });

    store.put('styles', {
      id: 'style-v5-bundle',
      name: 'V5 통합 프리셋',
      stylePrompt: 'artist:example',
      qualityPrompt: 'best quality',
      suffixPrompt: 'soft lighting',
      negativePrompt: 'blurry',
      generation: {
        model: 'v5-full',
        framing: 'cowboy_shot',
        background: 'transparent',
        width: 832,
        height: 1216,
        steps: 24,
        guidance: 4.5,
        sampler: 'k_euler_ancestral',
        addQualityTags: true,
      },
    });

    const applied = studio.applyStyle('style-v5-bundle');
    assert.equal(applied.stylePrompt, 'artist:example');
    assert.equal(applied.qualityPrompt, 'best quality');
    assert.equal(applied.model, 'v5-full');
    assert.equal(applied.framing, 'cowboy_shot');
    assert.equal(applied.background, 'transparent');
    assert.equal(applied.steps, 24);
    assert.equal(applied.guidance, 4.5);
    assert.equal(applied.addQualityTags, true);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('queue clear supports single job, project scope, folder scope, all scope, and folder+projects delete', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-queue-clear-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const f1 = studio.createFolder({ name: '폴더 A' });
    const f2 = studio.createFolder({ name: '폴더 B' });
    const p1 = studio.createProject({ name: '캐릭터 1', folderId: f1.id, characterTags: '1girl' });
    const p2 = studio.createProject({ name: '캐릭터 2', folderId: f1.id, characterTags: '1girl' });
    const p3 = studio.createProject({ name: '캐릭터 3', folderId: f2.id, characterTags: '1girl' });

    for (const p of [p1, p2, p3]) {
      studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'smile' });
      studio.updatePreset(p.id, p.presets[1]!.id, { prompt: 'sad' });
    }
    studio.enqueue({ projectIds: [p1.id, p2.id, p3.id], presetIds: [p1, p2, p3].flatMap(p => [p.presets[0]!.id, p.presets[1]!.id]) });
    assert.equal(store.list<Job>('jobs').length, 6);

    // Delete single job
    const firstJob = store.list<Job>('jobs')[0]!;
    studio.deleteJob(firstJob.id);
    assert.equal(store.list<Job>('jobs').length, 5);

    // Clear by project (p1 had 1 remaining job)
    const clearedProj = studio.clearJobs({ scope: 'project', projectId: p1.id });
    assert.equal(clearedProj.deleted, 1);
    assert.equal(store.list<Job>('jobs').length, 4);

    // Clear by folder f1 (clears p2's 2 jobs, leaving p3's 2 jobs)
    const clearedFolder = studio.clearJobs({ scope: 'folder', folderId: f1.id });
    assert.equal(clearedFolder.deleted, 2);
    assert.equal(store.list<Job>('jobs').length, 2);

    // Clear all
    const clearedAll = studio.clearJobs({ scope: 'all' });
    assert.equal(clearedAll.deleted, 2);
    assert.equal(store.list<Job>('jobs').length, 0);

    // Delete folder f1 together with its projects (p1, p2)
    const delRes = studio.deleteFolder(f1.id, true);
    assert.equal(delRes.deletedProjects, 2);
    assert.equal(store.list('projects').length, 1);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('studio allows V5 precise references (including outfit and strength up to 5) and guards V4.5 bounds', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-v5-ref-'));
  try {
    const store = new Store(dir, randomBytes(32));
    let capturedRefs: unknown[] = [];
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#f5a' } }).png().toBuffer();
    const studio = new Studio(store, {
      startWorker: false,
      subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 500 }),
      generate: async req => { capturedRefs = req.references; return { buffer: png, mime: 'image/png' }; },
    });
    store.addAccount('Opus', 'test-token-1234567890');
    const p = studio.createProject({ name: '의상 테스트', characterTags: '1girl, pink hair' });
    studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'smile' });
    const refAsset = await studio.saveAsset(p.id, null, png, 'reference', 'outfit.png', false);
    studio.updateProject(p.id, {
      references: [
        { assetId: refAsset.id, enabled: true, strength: 2.5, fidelity: 1, mode: 'outfit' },
        { assetId: refAsset.id, enabled: true, strength: 1.5, fidelity: 1, mode: 'character', preferSameOutfit: true },
      ],
    });

    // V4.5 rejects outfit mode / strength > 1
    studio.saveSettings({ ...store.settings, model: 'v4.5-full', allowAnlas: true });
    assert.throws(() => studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /의상\(Outfit\)/);

    // V5 requires allowAnlas for references, then succeeds and forwards preferSameOutfit + outfit
    studio.saveSettings({ ...store.settings, model: 'v5-full', allowAnlas: false });
    assert.throws(() => studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /Anlas/);

    // Explicit confirmReferenceAnlas allows reference generation even while global allowAnlas stays false
    const res = studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id], confirmReferenceAnlas: true });
    assert.equal(res.queued, 1);
    await studio.tick();
    assert.equal(capturedRefs.length, 2);
    assert.equal((capturedRefs[0] as { mode: string; strength: number }).mode, 'outfit');
    assert.equal((capturedRefs[0] as { mode: string; strength: number }).strength, 2.5);
    assert.equal((capturedRefs[1] as { preferSameOutfit?: boolean }).preferSameOutfit, true);

    // Right-click addReferencesFromAssets clones preset image (including from another character!) into standalone reference asset
    const genAsset = await studio.saveAsset(p.id, p.presets[1]!.id, png, 'generated', 'happy.png', true);
    const added = await studio.addReferencesFromAssets(p.id, { assetIds: [genAsset.id] });
    assert.equal(added.added, 1);
    assert.equal(added.project.references.length, 3);
    assert.notEqual(added.project.references[2]!.assetId, genAsset.id);

    const other = studio.createProject({ name: '다른 캐릭터', characterTags: '1girl, black hair' });
    const crossAdded = await studio.addReferencesFromAssets(other.id, { assetIds: [genAsset.id], mode: 'outfit' });
    assert.equal(crossAdded.added, 1);
    assert.equal(crossAdded.project.references[0]!.mode, 'outfit');
    assert.equal(store.get<{ id: string }>('assets', crossAdded.project.references[0]!.assetId)?.id, crossAdded.project.references[0]!.assetId);

    // AI style edit permission box (allowAiStyleEdit) guards updateStylePromptsByAgent
    assert.throws(() => studio.updateStylePromptsByAgent({ stylePrompt: 'hijack' }), /잠겨 있습니다/);
    studio.saveSettings({ ...store.settings, allowAiStyleEdit: true, cfgRescale: 0.25 });
    const updatedStyle = studio.updateStylePromptsByAgent({
      stylePrompt: 'artist:pastel, soft shading',
      qualityPrompt: 'best quality',
      savePresetName: 'AI 추천 파스텔 화풍',
    });
    assert.equal(updatedStyle.settings.stylePrompt, 'artist:pastel, soft shading');
    assert.equal(updatedStyle.savedPreset?.name, 'AI 추천 파스텔 화풍');
    assert.equal(updatedStyle.savedPreset?.generation?.cfgRescale, 0.25);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('per-character and per-folder style presets respect overwrite flag, and rollback works for preset, character, and folder', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-style-rollback-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const styleA = store.put('styles', {
      id: 'style-a', name: '개별 파스텔', stylePrompt: 'artist:alpha', qualityPrompt: 'best quality', suffixPrompt: '', negativePrompt: 'ugly',
      generation: { model: 'v5-full', width: 832, height: 1216, steps: 28, guidance: 5, cfgRescale: 0.2, sampler: 'k_euler_ancestral' },
    });
    const styleB = store.put('styles', {
      id: 'style-b', name: '폴더 수채화', stylePrompt: 'artist:beta', qualityPrompt: 'amazing quality', suffixPrompt: '', negativePrompt: 'blurry',
      generation: { model: 'v4.5-full', width: 1024, height: 1024, steps: 24, guidance: 6, cfgRescale: 0, sampler: 'k_euler_ancestral' },
    });

    const folder = studio.createFolder({ name: '화풍 테스트 폴더' });
    const p1 = studio.createProject({ name: '캐릭터 1', folderId: folder.id, sheet: '원본 시트 1', characterTags: '1girl, blue eyes' });
    const p2 = studio.createProject({ name: '캐릭터 2', folderId: folder.id, sheet: '원본 시트 2', characterTags: '1girl, red eyes' });

    // Assign styleA to p1 individually
    studio.updateProject(p1.id, { stylePresetId: styleA.id });
    assert.equal(studio.resolveProjectSettings(studio.project(p1.id)).stylePrompt, 'artist:alpha');

    // Folder style without overwrite skips p1 (already has styleA) and applies styleB to p2 only
    const firstApply = studio.applyFolderStyle(folder.id, { stylePresetId: styleB.id, overwriteExisting: false });
    assert.equal(firstApply.updated, 1);
    assert.equal(firstApply.skipped, 1);
    assert.equal(studio.project(p1.id).stylePresetId, styleA.id);
    assert.equal(studio.project(p2.id).stylePresetId, styleB.id);

    // Enqueue uses each character's own resolved style preset
    studio.updatePreset(p1.id, studio.project(p1.id).presets[0]!.id, { prompt: 'calm smile' });
    studio.updatePreset(p2.id, studio.project(p2.id).presets[0]!.id, { prompt: 'bright smile' });
    studio.enqueue({ projectIds: [p1.id, p2.id], presetIds: [studio.project(p1.id).presets[0]!.id, studio.project(p2.id).presets[0]!.id] });
    const jobs = store.list<Job>('jobs');
    assert.ok(jobs.find(j => j.projectId === p1.id)!.prompt.includes('artist:alpha'));
    assert.ok(jobs.find(j => j.projectId === p2.id)!.prompt.includes('artist:beta'));

    // Folder style WITH overwrite overwrites p1 as well
    const secondApply = studio.applyFolderStyle(folder.id, { stylePresetId: styleB.id, overwriteExisting: true });
    assert.equal(secondApply.updated, 1);
    assert.equal(studio.project(p1.id).stylePresetId, styleB.id);

    // Simulate AI plans mutating p1 and p2 (which saves automatic ai-plan snapshots!)
    const curP1 = studio.project(p1.id);
    const curP2 = studio.project(p2.id);
    const beforeP1Tags = curP1.characterTags;
    const beforeP2Tags = curP2.characterTags;
    const plan1 = mechanicalPlan(curP1, studio.resolveProjectSettings(curP1));
    plan1.design.identity.hair.tags = 'green hair';
    plan1.presets[0] = { ...plan1.presets[0]!, prompt: 'ai messed up neutral' };
    plan1.presets[1] = { ...plan1.presets[1]!, prompt: 'ai messed up happy' };
    studio.saveAgentPlan(plan1);

    const plan2 = mechanicalPlan(curP2, studio.resolveProjectSettings(curP2));
    plan2.design.identity.hair.tags = 'yellow hair';
    studio.saveAgentPlan(plan2);

    assert.ok(studio.project(p1.id).characterTags.includes('green hair'));
    assert.equal(studio.project(p1.id).presets[0]!.prompt, 'ai messed up neutral');

    // 1) Preset-only rollback on p1 restores ONLY preset[0] (neutral) while keeping happy & characterTags
    const aiSnap1 = studio.listProjectSnapshots(p1.id).find(s => s.source === 'ai-plan')!;
    studio.rollbackProject(p1.id, { snapshotId: aiSnap1.id, presetKey: curP1.presets[0]!.key });
    assert.equal(studio.project(p1.id).presets[0]!.prompt, 'calm smile');
    assert.equal(studio.project(p1.id).presets[1]!.prompt, 'ai messed up happy');
    assert.ok(studio.project(p1.id).characterTags.includes('green hair'));

    // 2) Folder-wide last-AI rollback restores BOTH p1 and p2 back to pre-AI state!
    const summary = studio.listFolderRollbackSummary(folder.id);
    assert.equal(summary.lastAiEligible.length, 2);
    const rolledFolder = studio.rollbackFolder(folder.id, { mode: 'last-ai' });
    assert.equal(rolledFolder.restored, 2);
    assert.equal(studio.project(p1.id).characterTags, beforeP1Tags);
    assert.equal(studio.project(p2.id).characterTags, beforeP2Tags);

    // 3) Undo the rollback via the auto-created pre-rollback batch snapshot!
    const undone = studio.rollbackFolder(folder.id, { mode: 'batch', batchId: rolledFolder.backupBatchId });
    assert.equal(undone.restored, 2);
    assert.ok(studio.project(p2.id).characterTags.includes('yellow hair'));

    // 4) Bulk preset deletion (selected & all) saves a rollback snapshot so deleted presets can be restored
    const p1BeforeDel = studio.project(p1.id);
    const delSelected = studio.deletePresets(p1.id, { presetIds: [p1BeforeDel.presets[0]!.id, p1BeforeDel.presets[1]!.id] });
    assert.equal(delSelected.deleted, 2);
    assert.equal(studio.project(p1.id).presets.length, p1BeforeDel.presets.length - 2);
    const delAll = studio.deletePresets(p1.id, { all: true });
    assert.equal(delAll.deleted, p1BeforeDel.presets.length - 2);
    assert.equal(studio.project(p1.id).presets.length, 0);
    const preDelSnap = studio.listProjectSnapshots(p1.id)[0]!;
    studio.rollbackProject(p1.id, { snapshotId: preDelSnap.id });
    assert.equal(studio.project(p1.id).presets.length, p1BeforeDel.presets.length - 2);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('style preset application and per-character resolution preserve global security, agent, queue, and export settings', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-style-preserve-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });

    // User temporarily unlocks AI style edit + MCP agent call and saves a style preset via AI
    studio.saveSettings({
      allowAiStyleEdit: true,
      allowMcpAgentCall: true,
      agentSystemPrompt: 'OLD_SYSTEM_PROMPT',
      githubRepo: 'old/repo',
      delayMs: 5000,
      autoSwitchAccounts: false,
      minQuotaPercent: 15,
      exportQuality: 65,
      exportMaxSide: 1024,
      model: 'v5-full',
      steps: 24,
      guidance: 4.5,
    });
    const { savedPreset } = studio.updateStylePromptsByAgent({
      stylePrompt: 'artist:watercolor',
      qualityPrompt: 'best quality',
      savePresetName: 'AI 수채화',
    });
    assert.ok(savedPreset);

    // Also simulate a legacy style preset already stored in SQLite with polluted global fields
    const legacyStyle = store.put<StylePreset>('styles', {
      id: 'legacy-polluted-style',
      name: '레거시 화풍',
      stylePrompt: 'artist:legacy',
      qualityPrompt: 'great quality',
      suffixPrompt: '',
      negativePrompt: 'blurry',
      generation: {
        model: 'v5-curated',
        steps: 22,
        allowAiStyleEdit: true,
        allowMcpAgentCall: true,
        agentSystemPrompt: 'LEGACY_PROMPT',
        githubRepo: 'legacy/repo',
        delayMs: 9000,
        autoSwitchAccounts: false,
        minQuotaPercent: 30,
        exportQuality: 55,
        exportMaxSide: 512,
      },
    });

    // User now locks down permissions and updates global app preferences
    studio.saveSettings({
      allowAiStyleEdit: false,
      allowMcpAgentCall: false,
      agentSystemPrompt: 'CURRENT_USER_PROMPT',
      githubRepo: 'current/repo',
      delayMs: 2200,
      autoSwitchAccounts: true,
      minQuotaPercent: 5,
      exportQuality: 92,
      exportMaxSide: 0,
    });

    // Applying either preset restores generation/style fields WITHOUT unlocking security flags or overwriting global prefs
    for (const styleId of [savedPreset.id, legacyStyle.id]) {
      const applied = studio.applyStyle(styleId);
      assert.equal(applied.allowAiStyleEdit, false, `applyStyle(${styleId}) must not unlock allowAiStyleEdit`);
      assert.equal(applied.allowMcpAgentCall, false, `applyStyle(${styleId}) must not unlock allowMcpAgentCall`);
      assert.equal(applied.agentSystemPrompt, 'CURRENT_USER_PROMPT');
      assert.equal(applied.githubRepo, 'current/repo');
      assert.equal(applied.delayMs, 2200);
      assert.equal(applied.autoSwitchAccounts, true);
      assert.equal(applied.minQuotaPercent, 5);
      assert.equal(applied.exportQuality, 92);
      assert.equal(applied.exportMaxSide, 0);
    }
    assert.equal(store.settings.stylePrompt, 'artist:legacy');
    assert.equal(store.settings.model, 'v5-curated');
    assert.equal(store.settings.steps, 22);

    // Per-character resolution of legacy style preset must also preserve global allowAiStyleEdit=false in design brief
    const proj = studio.createProject({ name: '보안 캐릭터', sheet: '차분한 인물' });
    const assigned = studio.updateProject(proj.id, { stylePresetId: legacyStyle.id });
    const resolved = studio.resolveProjectSettings(assigned);
    assert.equal(resolved.stylePrompt, 'artist:legacy');
    assert.equal(resolved.model, 'v5-curated');
    assert.equal(resolved.allowAiStyleEdit, false);
    assert.equal(resolved.allowMcpAgentCall, false);
    assert.equal(resolved.agentSystemPrompt, 'CURRENT_USER_PROMPT');
    const brief = buildDesignBrief(assigned, resolved, store.list<GuideModule>('modules'));
    assert.equal(brief.lockedSettings.allowAiStyleEdit, false);
    assert.equal(brief.instructions.includes('lockedSettings.allowAiStyleEdit is TRUE'), false);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('project and single-preset rollback prevent duplicate preset IDs and foreign-preset resultAssetId bindings', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-rollback-ids-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#33aa88' } }).png().toBuffer();

    const p = studio.createProject({ name: '롤백 무결성', characterTags: '1girl' });
    const happyPreset = p.presets.find(x => x.key === 'happy')!;
    const assetA1 = await studio.saveAsset(p.id, happyPreset.id, png, 'generated', 'happy.png', true);

    // Case 1: Rename preset key happy -> joy, then single-preset rollback for presetKey='happy'
    studio.updatePreset(p.id, happyPreset.id, { key: 'joy', label: '환희' });
    const snapBeforeRename = studio.listProjectSnapshots(p.id)[0]!;
    assert.equal(snapBeforeRename.project.presets.find(x => x.id === happyPreset.id)?.key, 'happy');

    const afterSingle = studio.rollbackProject(p.id, { snapshotId: snapBeforeRename.id, presetKey: 'happy', restoreImageSelections: true }).project;
    const ids = afterSingle.presets.map(x => x.id);
    assert.equal(new Set(ids).size, ids.length, 'single-preset rollback must never produce duplicate preset IDs');
    const joyNow = afterSingle.presets.find(x => x.key === 'joy')!;
    const happyNow = afterSingle.presets.find(x => x.key === 'happy')!;
    assert.notEqual(happyNow.id, joyNow.id);
    assert.equal(joyNow.resultAssetId, assetA1.id);
    assert.equal(happyNow.resultAssetId, null, 'restored happy preset must not steal joy preset asset');
    // Codex repair & request still work cleanly on joy's asset
    assert.equal(makeCodexRepairRequest(afterSingle, store.list<Asset>('assets'), [assetA1.id]).count, 1);
    await getAssetForEdit(studio, { assetId: assetA1.id });

    // Case 2: Full project rollback to snapBeforeRename should match happyPreset by ID (not by recreated happy key)
    const afterFull = studio.rollbackProject(p.id, { snapshotId: snapBeforeRename.id, restoreImageSelections: true }).project;
    const restoredHappy = afterFull.presets.find(x => x.key === 'happy')!;
    assert.equal(restoredHappy.id, happyPreset.id);
    assert.equal(restoredHappy.resultAssetId, assetA1.id);
    assert.equal(store.get<Asset>('assets', assetA1.id)!.presetId, restoredHappy.id);

    // Case 3: Delete preset happy (id=P1, asset=A1), recreate a brand-new happy (id=P2), rollback -> never bind P1's A1 to P2
    studio.deletePreset(p.id, happyPreset.id);
    const snapBeforeDelete = studio.listProjectSnapshots(p.id)[0]!;
    const recreated = studio.addPreset(p.id, { key: 'happy', label: '새 기쁨', prompt: 'grin' });
    assert.notEqual(recreated.id, happyPreset.id);

    const rolledRecreated = studio.rollbackProject(p.id, { snapshotId: snapBeforeDelete.id, presetKey: 'happy', restoreImageSelections: true }).project;
    const happyAfter = rolledRecreated.presets.find(x => x.key === 'happy')!;
    if (happyAfter.resultAssetId) {
      const boundAsset = store.get<Asset>('assets', happyAfter.resultAssetId)!;
      assert.equal(boundAsset.presetId, happyAfter.id, 'resultAssetId must always belong to the same presetId');
    }

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('deleteProject and deleteFolder(deleteProjects=true) remove orphaned asset rows and files on disk', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-delete-assets-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#4466ee' } }).png().toBuffer();

    const folder = studio.createFolder({ name: '삭제 테스트 폴더' });
    const p1 = studio.createProject({ name: '삭제 대상 1', folderId: folder.id });
    const p2 = studio.createProject({ name: '삭제 대상 2', folderId: folder.id });
    const keep = studio.createProject({ name: '유지 대상' });

    const a1Gen = await studio.saveAsset(p1.id, p1.presets[0]!.id, png, 'generated', 'p1.png', true);
    const a1Ref = await studio.saveAsset(p1.id, null, png, 'reference', 'p1-ref.png', false);
    const a2Gen = await studio.saveAsset(p2.id, p2.presets[0]!.id, png, 'generated', 'p2.png', true);
    const keepAsset = await studio.saveAsset(keep.id, keep.presets[0]!.id, png, 'generated', 'keep.png', true);

    const a1GenPath = studio.assetPath(a1Gen.id);
    const a1RefPath = studio.assetPath(a1Ref.id);
    const a2GenPath = studio.assetPath(a2Gen.id);
    const keepPath = studio.assetPath(keepAsset.id);
    assert.ok(existsSync(a1GenPath) && existsSync(a1RefPath) && existsSync(a2GenPath) && existsSync(keepPath));

    // Delete single project p1
    studio.deleteProject(p1.id);
    assert.equal(store.get<Asset>('assets', a1Gen.id), undefined);
    assert.equal(store.get<Asset>('assets', a1Ref.id), undefined);
    assert.equal(existsSync(a1GenPath), false, 'deleted project generated asset file must be removed from disk');
    assert.equal(existsSync(a1RefPath), false, 'deleted project reference asset file must be removed from disk');
    assert.ok(existsSync(a2GenPath) && existsSync(keepPath));

    // Delete folder with projects (deletes p2)
    studio.deleteFolder(folder.id, true);
    assert.equal(store.get<Asset>('assets', a2Gen.id), undefined);
    assert.equal(existsSync(a2GenPath), false, 'deleteFolder(deleteProjects=true) must remove project asset files from disk');
    assert.ok(store.get<Asset>('assets', keepAsset.id));
    assert.ok(existsSync(keepPath));

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('deleting a style preset clears dangling folder/project stylePresetId references and FolderDialog sanitizes deleted style IDs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-del-style-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const styleRes = await fetch(`${baseUrl}/api/styles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ name: '임시 화풍', stylePrompt: 'artist:temp', qualityPrompt: '', suffixPrompt: '', negativePrompt: '' }),
    });
    const style = await styleRes.json() as StylePreset;
    const folder = studio.createFolder({ name: '화풍 폴더' });
    const proj = studio.createProject({ name: '화풍 캐릭터', folderId: folder.id });
    studio.applyFolderStyle(folder.id, { stylePresetId: style.id, overwriteExisting: true });
    assert.equal(studio.folder(folder.id).stylePresetId, style.id);
    assert.equal(studio.project(proj.id).stylePresetId, style.id);

    // FolderDialog with a stale/deleted stylePresetId must select "" (default) instead of keeping a dangling UUID
    const staleFolderHtml = renderToStaticMarkup(React.createElement(FolderDialog, {
      folder: { ...studio.folder(folder.id), stylePresetId: 'deleted-style-uuid' },
      count: 1,
      styles: [],
      refresh: async () => {},
      onClose: () => {},
      onSaved: () => {},
      onRemoved: () => {},
    }));
    assert.match(staleFolderHtml, /<option value="" selected=""/, 'FolderDialog should sanitize dangling stylePresetId to default option');

    // Deleting the style via HTTP must clear dangling stylePresetId on both folder and project
    const delRes = await fetch(`${baseUrl}/api/styles/${style.id}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(delRes.status, 200);
    assert.equal(studio.folder(folder.id).stylePresetId, null);
    assert.equal(studio.project(proj.id).stylePresetId, null);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('FolderDialog preserves valid folder.stylePresetId when styles load asynchronously and sanitizes deleted styles', async () => {
  type FolderDialogProps = Parameters<typeof FolderDialog>[0];
  const validStyle: StylePreset = {
    id: 'style-async-1',
    name: '수채화 화풍',
    stylePrompt: 'watercolor',
    qualityPrompt: '',
    suffixPrompt: '',
    negativePrompt: '',
  };
  const collectText = (node: unknown): string => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join('');
    if (React.isValidElement<{ children?: unknown }>(node)) return collectText(node.props.children);
    return '';
  };
  const findElement = (
    node: unknown,
    predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  ): React.ReactElement<Record<string, unknown>> | undefined => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findElement(child, predicate);
        if (found) return found;
      }
      return undefined;
    }
    if (!React.isValidElement<Record<string, unknown>>(node)) return undefined;
    if (predicate(node)) return node;
    return findElement(node.props.children, predicate);
  };
  const mountFolderDialog = () => {
    const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } })
      .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const states: unknown[] = [];
    return (props: FolderDialogProps) => {
      const prevDispatcher = internals.H;
      let hookIndex = 0;
      internals.H = {
        useState: (init: unknown) => {
          const idx = hookIndex++;
          if (idx >= states.length) {
            states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
          }
          return [
            states[idx],
            (next: unknown) => {
              states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next;
            },
          ];
        },
      };
      try {
        return FolderDialog(props);
      } finally {
        internals.H = prevDispatcher;
      }
    };
  };
  const baseProps = (folder: ProjectFolder, styles: StylePreset[]): FolderDialogProps => ({
    folder,
    count: 1,
    styles,
    refresh: async () => {},
    onClose: () => {},
    onSaved: () => {},
    onRemoved: () => {},
  });

  const capturedPosts: Array<{ url: string; body: unknown }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/session') {
      return new Response(JSON.stringify({ csrfToken: 'test-csrf' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/style') && init?.method === 'POST') {
      capturedPosts.push({ url, body: JSON.parse(String(init.body ?? 'null')) });
      return new Response(JSON.stringify({ updated: 1, skipped: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch in FolderDialog test: ${url}`);
  }) as typeof fetch;

  const clickApply = async (tree: React.ReactElement) => {
    const applyBtn = findElement(tree, el => el.type === Button && collectText(el.props.children).includes('폴더에 화풍 적용'));
    assert.ok(applyBtn && typeof applyBtn.props.onClick === 'function');
    (applyBtn.props.onClick as () => void)();
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  const getSelect = (tree: React.ReactElement) => {
    const select = findElement(tree, el => el.type === 'select');
    assert.ok(select);
    return select;
  };

  try {
    // 1. Async styles arrival preserves valid folder.stylePresetId and does not wipe it on Apply
    const folderValid: ProjectFolder = {
      id: 'f-async',
      name: '비동기 폴더',
      stylePresetId: validStyle.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const renderAsync = mountFolderDialog();
    let tree = renderAsync(baseProps(folderValid, []));
    assert.equal(getSelect(tree).props.value, '');
    tree = renderAsync(baseProps(folderValid, [validStyle]));
    assert.equal(getSelect(tree).props.value, validStyle.id);
    await clickApply(tree);
    assert.deepEqual(capturedPosts.at(-1), {
      url: '/api/folders/f-async/style',
      body: { stylePresetId: validStyle.id, overwriteExisting: false },
    });

    // 2. Deleted stylePresetId once styles load still sanitizes safely to '' / null
    const folderDeleted: ProjectFolder = { ...folderValid, id: 'f-deleted', stylePresetId: 'deleted-style-uuid' };
    const renderDeleted = mountFolderDialog();
    tree = renderDeleted(baseProps(folderDeleted, []));
    assert.equal(getSelect(tree).props.value, '');
    tree = renderDeleted(baseProps(folderDeleted, [validStyle]));
    assert.equal(getSelect(tree).props.value, '');
    await clickApply(tree);
    assert.deepEqual(capturedPosts.at(-1), {
      url: '/api/folders/f-deleted/style',
      body: { stylePresetId: null, overwriteExisting: false },
    });

    // 3. Explicit user clear to '' stays '' across subsequent styles updates
    const folderClear: ProjectFolder = { ...folderValid, id: 'f-clear' };
    const renderClear = mountFolderDialog();
    tree = renderClear(baseProps(folderClear, [validStyle]));
    assert.equal(getSelect(tree).props.value, validStyle.id);
    (getSelect(tree).props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '' } });
    tree = renderClear(baseProps(folderClear, [validStyle]));
    assert.equal(getSelect(tree).props.value, '');
    await clickApply(tree);
    assert.deepEqual(capturedPosts.at(-1), {
      url: '/api/folders/f-clear/style',
      body: { stylePresetId: null, overwriteExisting: false },
    });

    // 4. Style deleted while dialog is open sanitizes to '' / null
    const folderRemovedLive: ProjectFolder = { ...folderValid, id: 'f-removed-live' };
    const renderLive = mountFolderDialog();
    tree = renderLive(baseProps(folderRemovedLive, [validStyle]));
    assert.equal(getSelect(tree).props.value, validStyle.id);
    tree = renderLive(baseProps(folderRemovedLive, []));
    assert.equal(getSelect(tree).props.value, '');
    await clickApply(tree);
    assert.deepEqual(capturedPosts.at(-1), {
      url: '/api/folders/f-removed-live/style',
      body: { stylePresetId: null, overwriteExisting: false },
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});
