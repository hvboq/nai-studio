import { randomInt } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { Store, id, now } from './store.js';
import { EMOTIONS, type Project, type ProjectFolder, type ProjectSnapshot, type SnapshotSource, type Preset, type Settings, type Asset, type Job, type Reference, type ExportOptions, type Account, type StyleGenerationSettings, type StylePreset, type GuideModule } from '../shared/types.js';
import { settingsSchema, settingsPatchSchema, projectCreateSchema, projectPatchSchema, presetSchema, batchSchema, uiBatchSchema, addReferencesFromAssetsSchema, exportSchema, agentPlanSchema, setPresetSeedSchema, updateStylePromptsSchema, folderStyleSchema, readModuleSchema, checkpointSchema, rollbackProjectSchema, rollbackFolderSchema, validateAgentTags, folderSchema, folderIdSchema, moveProjectsSchema } from './validation.js';
import { BUILTIN_DANBOORU_OFFLINE_MODULE_ID, BUILTIN_E621_FURRY_MODULE_ID, BUILTIN_WORKFLOW_MODULE_ID } from './design-workflow.js';
import { fetchSubscription, generateImage, NovelAIError, isFreeEligible } from './novelai.js';
import { parseImport } from './imports.js';
import { createExport } from './exports.js';
import { compileCharacterTags, designSourceFingerprint, designStatus, IDENTITY_PARTS, promptContextFingerprint, sourceSheetHash } from './design.js';
import { validatePromptPlan } from './prompt-policy.js';
import { ALLOWED_IMAGE_EXTENSIONS, UUID_PATTERN, resolveInsideDir } from './path-safety.js';

export class StudioError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
const STYLE_GENERATION_KEYS = [
  'model', 'framing', 'background', 'backgroundPrompt',
  'width', 'height', 'steps', 'guidance', 'cfgRescale',
  'sampler', 'seed', 'addQualityTags', 'allowAnlas',
] as const;
export function pickStyleGeneration(source?: Partial<Settings>): Partial<StyleGenerationSettings> {
  if (!source) return {};
  const out: Partial<StyleGenerationSettings> = {};
  for (const key of STYLE_GENERATION_KEYS) {
    if (source[key] !== undefined) {
      (out as Record<string, unknown>)[key] = source[key];
    }
  }
  return out;
}
export const joinPrompt = (...parts: string[]) => parts.filter(p => p.length > 0).join(', ');
export function composePrompt(settings: Settings, project: Project, preset: Preset) {
  const framing = preset.framing?.trim() ?? '';
  const background = settings.background === 'transparent'
    ? 'transparent background'
    : settings.background === 'custom'
      ? (settings.backgroundPrompt?.trim() ?? '')
      : settings.background === 'ai'
        ? (preset.background?.trim() ?? '')
        : 'white background';
  const detached = Boolean(preset.detachCharacterDesign);
  const tags = joinPrompt(settings.stylePrompt, settings.qualityPrompt, settings.addQualityTags ? 'best quality, amazing quality, very aesthetic' : '', detached ? '' : project.characterTags, preset.prompt, framing, background);
  const descriptions = settings.model.startsWith('v5') ? [detached ? '' : (project.characterNaturalLanguage ?? ''), preset.naturalLanguage ?? ''].filter(part => part.trim().length > 0) : [];
  const prompt = descriptions.length ? [tags, ...descriptions, settings.suffixPrompt].filter(part => part.length > 0).join('\n\n') : joinPrompt(tags, settings.suffixPrompt);
  return { prompt, negativePrompt: joinPrompt(settings.negativePrompt, detached ? '' : project.negativeTags, preset.negativePrompt) };
}
function makePreset(key: string, label: string, prompt: string): Preset { return { id: id(), key, label, prompt, negativePrompt: '', enabled: true, resultAssetId: null, revision: 1, suppressed: false }; }
type Dependencies = { generate?: typeof generateImage; subscription?: typeof fetchSubscription; startWorker?: boolean };

export class Studio {
  private busy = false;
  private timer?: NodeJS.Timeout;
  private abort?: AbortController;
  private nextRun = 0;
  private closed = false;
  private readonly generate: typeof generateImage;
  private readonly subscription: typeof fetchSubscription;
  constructor(readonly store: Store, options: Dependencies = {}) {
    this.generate = options.generate ?? generateImage; this.subscription = options.subscription ?? fetchSubscription;
    if (options.startWorker !== false) { this.timer = setInterval(() => { void this.tick().catch(() => { this.store.paused = true; }); }, 500); this.timer.unref(); }
  }
  project(projectId: string) { const p = this.store.get<Project>('projects', projectId); if (!p) throw new StudioError('캐릭터를 찾을 수 없습니다.', 404); return p; }
  folder(folderId: string) { const folder = this.store.get<ProjectFolder>('folders', folderId); if (!folder) throw new StudioError('폴더를 찾을 수 없습니다.', 404); return folder; }
  listFolders() {
    const counts = new Map<string, number>();
    for (const project of this.store.list<Project>('projects')) if (project.folderId) counts.set(project.folderId, (counts.get(project.folderId) ?? 0) + 1);
    return this.store.list<ProjectFolder>('folders').map(folder => ({ ...folder, projectCount: counts.get(folder.id) ?? 0 }));
  }
  private checkFolderName(name: string, exceptId?: string) {
    const normalized = name.normalize('NFC').toLocaleLowerCase('en-US');
    if (this.store.list<ProjectFolder>('folders').some(folder => folder.id !== exceptId && folder.name.normalize('NFC').toLocaleLowerCase('en-US') === normalized)) throw new StudioError('같은 이름의 폴더가 이미 있습니다.', 409);
  }
  createFolder(input: unknown): ProjectFolder {
    const { name } = folderSchema.parse(input); this.checkFolderName(name);
    const timestamp = now(); return this.store.put('folders', { id: id(), name, createdAt: timestamp, updatedAt: timestamp });
  }
  updateFolder(folderId: string, input: unknown): ProjectFolder {
    const { name } = folderSchema.parse(input), folder = this.folder(folderId); this.checkFolderName(name, folderId);
    return this.store.put('folders', { ...folder, name, updatedAt: now() });
  }
  deleteFolder(folderId: string, deleteProjects = false) {
    const filesToRemove: string[] = [];
    const result = this.store.transaction(() => {
      this.folder(folderId); let moved = 0, deletedProjects = 0;
      for (const project of this.store.list<Project>('projects')) if (project.folderId === folderId) {
        if (deleteProjects) {
          filesToRemove.push(...this.deleteProjectRows(project.id));
          deletedProjects++;
        } else {
          this.store.put('projects', { ...project, folderId: null, updatedAt: now() }); moved++;
        }
      }
      this.store.remove('folders', folderId); return { ok: true as const, moved, deletedProjects };
    });
    for (const file of filesToRemove) { try { unlinkSync(file); } catch { /* ignore missing file */ } }
    return result;
  }
  moveProjects(input: unknown) {
    const { projectIds, folderId } = moveProjectsSchema.parse(input);
    return this.store.transaction(() => {
      if (folderId !== null) this.folder(folderId);
      const projects = [...new Set(projectIds)].map(projectId => this.project(projectId));
      const updatedAt = now();
      const moved = projects.map(project => (project.folderId ?? null) === folderId ? project : this.store.put('projects', { ...project, folderId, updatedAt }));
      return { projects: moved, count: moved.length, folderId };
    });
  }
  preset(project: Project, presetId: string) { const p = project.presets.find(p => p.id === presetId); if (!p) throw new StudioError('프리셋을 찾을 수 없습니다.', 404); return p; }
  resolveProjectStyle(project: Project): StylePreset | null {
    return project.stylePresetId ? this.store.get<StylePreset>('styles', project.stylePresetId) ?? null : null;
  }
  resolveProjectSettings(project: Project): Settings {
    const base = this.store.settings;
    const style = this.resolveProjectStyle(project);
    if (!style) return base;
    return {
      ...base,
      ...pickStyleGeneration(style.generation),
      stylePrompt: style.stylePrompt,
      qualityPrompt: style.qualityPrompt,
      suffixPrompt: style.suffixPrompt,
      negativePrompt: style.negativePrompt,
    };
  }
  deleteStyle(styleId: string) {
    return this.store.transaction(() => {
      const ts = now();
      for (const folder of this.store.list<ProjectFolder>('folders')) {
        if (folder.stylePresetId === styleId) {
          this.store.put<ProjectFolder>('folders', { ...folder, stylePresetId: null, updatedAt: ts });
        }
      }
      for (const project of this.store.list<Project>('projects')) {
        if (project.stylePresetId === styleId) {
          this.store.put<Project>('projects', { ...project, stylePresetId: null, revision: project.revision + 1, updatedAt: ts });
        }
      }
      this.store.remove('styles', styleId);
      return { ok: true as const };
    });
  }
  isModuleEnabled(moduleId: string) {
    return Boolean(this.store.get<GuideModule>('modules', moduleId)?.enabled);
  }
  tagLookupOptions() {
    return {
      useLocalDanbooru: this.isModuleEnabled(BUILTIN_DANBOORU_OFFLINE_MODULE_ID),
      useLocalE621: this.isModuleEnabled(BUILTIN_E621_FURRY_MODULE_ID),
      dataDir: this.store.dataDir,
    };
  }
  listEnabledModules() {
    return this.store.list<GuideModule>('modules')
      .filter(mod => mod.enabled && mod.id !== BUILTIN_WORKFLOW_MODULE_ID && mod.content.trim())
      .map(mod => ({ id: mod.id, name: mod.name, description: mod.description }));
  }
  readEnabledModule(input: unknown) {
    const { moduleId } = readModuleSchema.parse(input);
    const key = moduleId.trim();
    const all = this.store.list<GuideModule>('modules');
    const mod = all.find(m => m.id === key) ?? all.find(m => m.name.trim().toLowerCase() === key.toLowerCase());
    if (!mod || !mod.enabled) {
      throw new StudioError('비활성화(OFF)되었거나 존재하지 않는 모듈입니다. 사용자가 켠(ON) 모듈만 읽을 수 있습니다.', 403);
    }
    return { id: mod.id, name: mod.name, description: mod.description, content: mod.content };
  }
  private recordSnapshot(project: Project, source: SnapshotSource, label: string, batchId?: string | null): ProjectSnapshot {
    return this.store.addSnapshot({
      id: id(),
      projectId: project.id,
      folderId: project.folderId ?? null,
      batchId: batchId ?? null,
      source,
      label,
      createdAt: now(),
      project: structuredClone(project),
    });
  }
  applyFolderStyle(folderId: string | null, input: unknown) {
    const data = folderStyleSchema.parse(input);
    const folder = folderId ? this.folder(folderId) : null;
    const style = data.stylePresetId ? this.store.get<StylePreset>('styles', data.stylePresetId) : null;
    if (data.stylePresetId && !style) throw new StudioError('그림체 프리셋을 찾을 수 없습니다.', 404);
    const overwriteExisting = data.overwriteExisting === true;
    const label = style ? `폴더 화풍 ‘${style.name}’ 일괄 적용 전` : '폴더 화풍 기본값 초기화 전';
    return this.store.transaction(() => {
      const timestamp = now();
      if (folder) this.store.put<ProjectFolder>('folders', { ...folder, stylePresetId: data.stylePresetId, updatedAt: timestamp });
      const scoped = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
      const batchId = id();
      let updated = 0, skipped = 0;
      for (const p of scoped) {
        const hasValidStyle = !!p.stylePresetId && !!this.store.get<StylePreset>('styles', p.stylePresetId);
        if (!overwriteExisting && hasValidStyle) { skipped++; continue; }
        if ((p.stylePresetId ?? null) === data.stylePresetId) { skipped++; continue; }
        this.recordSnapshot(p, 'folder-style', label, batchId);
        this.store.put<Project>('projects', { ...p, stylePresetId: data.stylePresetId, revision: p.revision + 1, updatedAt: timestamp });
        updated++;
      }
      return { ok: true as const, folderId, stylePresetId: data.stylePresetId, updated, skipped, batchId: updated > 0 ? batchId : null };
    });
  }
  listProjectSnapshots(projectId: string) {
    this.project(projectId);
    return this.store.listProjectSnapshots(projectId);
  }
  createProjectCheckpoint(projectId: string, input?: unknown) {
    const data = checkpointSchema.parse(input ?? {});
    const p = this.project(projectId);
    return this.recordSnapshot(p, 'checkpoint', data.label || `수동 백업 (rev ${p.revision})`);
  }
  createFolderCheckpoint(folderId: string | null, input?: unknown) {
    const data = checkpointSchema.parse(input ?? {});
    const folder = folderId ? this.folder(folderId) : null;
    const scoped = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
    if (!scoped.length) throw new StudioError('백업할 캐릭터가 이 폴더에 없습니다.');
    const batchId = id();
    const label = data.label || `${folder ? folder.name : '미분류'} 폴더 백업`;
    return this.store.transaction(() => {
      for (const p of scoped) this.recordSnapshot(p, 'checkpoint', label, batchId);
      return { ok: true as const, batchId, label, count: scoped.length, createdAt: now() };
    });
  }
  listFolderRollbackSummary(folderId: string | null) {
    if (folderId) this.folder(folderId);
    const scoped = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
    const ids = scoped.map(p => p.id);
    const allSnaps = this.store.listSnapshotsByProjectIds(ids);
    const lastAiByProject = new Map<string, ProjectSnapshot>();
    const batches = new Map<string, { batchId: string; label: string; source: SnapshotSource; createdAt: string; count: number; projectNames: string[] }>();
    for (const snap of allSnaps) {
      if (snap.source === 'ai-plan' && !lastAiByProject.has(snap.projectId)) lastAiByProject.set(snap.projectId, snap);
      if (snap.batchId) {
        const existing = batches.get(snap.batchId);
        if (existing) {
          existing.count++;
          if (!existing.projectNames.includes(snap.project.name)) existing.projectNames.push(snap.project.name);
        } else {
          batches.set(snap.batchId, { batchId: snap.batchId, label: snap.label, source: snap.source, createdAt: snap.createdAt, count: 1, projectNames: [snap.project.name] });
        }
      }
    }
    return {
      projectCount: scoped.length,
      lastAiEligible: [...lastAiByProject.values()].map(s => ({ projectId: s.projectId, projectName: s.project.name, snapshotId: s.id, createdAt: s.createdAt })),
      batches: [...batches.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    };
  }
  private restoreProjectFromSnapshot(current: Project, snap: ProjectSnapshot, restoreImageSelections: boolean): Project {
    const projectAssets = new Map(this.store.list<Asset>('assets').filter(a => a.projectId === current.id).map(a => [a.id, a]));
    const validResultFor = (assetId: string | null | undefined, presetId: string): string | null => {
      if (!assetId) return null;
      const asset = projectAssets.get(assetId);
      return asset && asset.presetId === presetId ? asset.id : null;
    };
    const currentById = new Map(current.presets.map(p => [p.id, p]));
    const currentByKey = new Map(current.presets.map(p => [p.key, p]));
    const claimedIds = new Set<string>();
    const restoredPresets: Preset[] = snap.project.presets.map(sp => {
      const byId = currentById.get(sp.id);
      const byKey = currentByKey.get(sp.key);
      const cur = byId && !claimedIds.has(byId.id)
        ? byId
        : (byKey && !claimedIds.has(byKey.id) ? byKey : undefined);
      let targetId = cur?.id ?? sp.id;
      if (claimedIds.has(targetId)) targetId = id();
      claimedIds.add(targetId);
      const snapResult = validResultFor(sp.resultAssetId, targetId);
      const curResult = validResultFor(cur?.resultAssetId, targetId);
      const keepResult = restoreImageSelections
        ? (snapResult ?? curResult)
        : (curResult ?? snapResult);
      return {
        ...structuredClone(sp),
        id: targetId,
        resultAssetId: keepResult,
        revision: Math.max(cur?.revision ?? 0, sp.revision) + 1,
      };
    });
    const stylePresetId = snap.project.stylePresetId && this.store.get<StylePreset>('styles', snap.project.stylePresetId)
      ? snap.project.stylePresetId
      : null;
    const references = snap.project.references.filter(r => projectAssets.has(r.assetId)).map(r => ({ ...r }));
    const restoredIds = new Set(restoredPresets.map(p => p.id));
    for (const j of this.store.list<Job>('jobs')) {
      if (j.projectId === current.id && !restoredIds.has(j.presetId) && ['queued', 'waiting', 'running'].includes(j.status)) this.cancelJob(j.id);
    }
    return this.store.put<Project>('projects', {
      ...current,
      name: snap.project.name,
      exportName: snap.project.exportName,
      sheet: snap.project.sheet,
      characterTags: snap.project.characterTags,
      characterNaturalLanguage: snap.project.characterNaturalLanguage ?? '',
      negativeTags: snap.project.negativeTags,
      design: snap.project.design ? structuredClone(snap.project.design) : undefined,
      stylePresetId,
      references,
      presets: restoredPresets,
      revision: current.revision + 1,
      updatedAt: now(),
    });
  }
  rollbackProject(projectId: string, input: unknown) {
    const data = rollbackProjectSchema.parse(input);
    const snap = this.store.getSnapshot(data.snapshotId);
    if (!snap || snap.projectId !== projectId) throw new StudioError('롤백할 스냅샷을 찾을 수 없습니다.', 404);
    const restoreImageSelections = data.restoreImageSelections === true;
    return this.store.transaction(() => {
      const current = this.project(projectId);
      const backup = this.recordSnapshot(current, 'pre-rollback', data.presetKey ? `프리셋 ‘${data.presetKey}’ 롤백 직전 자동 백업` : '캐릭터 롤백 직전 자동 백업');
      if (data.presetKey) {
        const snapPreset = snap.project.presets.find(p => p.key === data.presetKey);
        if (!snapPreset) throw new StudioError('해당 스냅샷에 선택한 프리셋이 존재하지 않습니다.', 404);
        const projectAssets = new Map(this.store.list<Asset>('assets').filter(a => a.projectId === current.id).map(a => [a.id, a]));
        const validResultFor = (assetId: string | null | undefined, presetId: string): string | null => {
          if (!assetId) return null;
          const asset = projectAssets.get(assetId);
          return asset && asset.presetId === presetId ? asset.id : null;
        };
        const existingIdx = current.presets.findIndex(p => p.key === data.presetKey);
        const cur = existingIdx >= 0 ? current.presets[existingIdx]! : undefined;
        const targetId = cur
          ? cur.id
          : (current.presets.some(p => p.id === snapPreset.id) ? id() : snapPreset.id);
        const snapResult = validResultFor(snapPreset.resultAssetId, targetId);
        const curResult = validResultFor(cur?.resultAssetId, targetId);
        const keepResult = restoreImageSelections
          ? (snapResult ?? curResult)
          : (curResult ?? snapResult);
        const restoredPreset: Preset = {
          ...structuredClone(snapPreset),
          id: targetId,
          resultAssetId: keepResult,
          revision: Math.max(cur?.revision ?? 0, snapPreset.revision) + 1,
        };
        const nextPresets = existingIdx >= 0
          ? current.presets.map((p, i) => i === existingIdx ? restoredPreset : p)
          : [...current.presets, restoredPreset];
        const updated = this.store.put<Project>('projects', { ...current, presets: nextPresets, revision: current.revision + 1, updatedAt: now() });
        return { project: updated, backupSnapshotId: backup.id, presetKey: data.presetKey };
      }
      const updated = this.restoreProjectFromSnapshot(current, snap, restoreImageSelections);
      return { project: updated, backupSnapshotId: backup.id };
    });
  }
  rollbackFolder(folderId: string | null, input: unknown) {
    const data = rollbackFolderSchema.parse(input);
    if (folderId) this.folder(folderId);
    const restoreImageSelections = data.restoreImageSelections === true;
    return this.store.transaction(() => {
      const scoped = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
      const targets: { project: Project; snap: ProjectSnapshot }[] = [];
      if (data.mode === 'last-ai') {
        const allSnaps = this.store.listSnapshotsByProjectIds(scoped.map(p => p.id));
        const latestAi = new Map<string, ProjectSnapshot>();
        for (const s of allSnaps) if (s.source === 'ai-plan' && !latestAi.has(s.projectId)) latestAi.set(s.projectId, s);
        for (const p of scoped) {
          const snap = latestAi.get(p.id);
          if (snap) targets.push({ project: p, snap });
        }
      } else {
        if (!data.batchId) throw new StudioError('롤백할 폴더 백업 시점을 선택하세요.');
        const batchSnaps = this.store.listBatchSnapshots(data.batchId);
        const byProject = new Map(batchSnaps.map(s => [s.projectId, s]));
        for (const p of scoped) {
          const snap = byProject.get(p.id);
          if (snap) targets.push({ project: p, snap });
        }
      }
      if (!targets.length) throw new StudioError('이 폴더에서 롤백할 수 있는 스냅샷 기록이 없습니다.');
      const backupBatchId = id();
      for (const { project } of targets) this.recordSnapshot(project, 'pre-rollback', '폴더 롤백 직전 자동 백업', backupBatchId);
      for (const { project, snap } of targets) this.restoreProjectFromSnapshot(project, snap, restoreImageSelections);
      return { ok: true as const, restored: targets.length, skipped: scoped.length - targets.length, backupBatchId };
    });
  }
  createProject(input: unknown): Project {
    const data = projectCreateSchema.parse(input);
    const folder = data.folderId ? this.folder(data.folderId) : null;
    const inheritedStyle = folder?.stylePresetId && this.store.get<StylePreset>('styles', folder.stylePresetId) ? folder.stylePresetId : null;
    const p: Project = { id: id(), name: data.name, exportName: data.exportName ?? data.name, folderId: data.folderId ?? null, stylePresetId: inheritedStyle, sheet: data.sheet ?? '', characterTags: data.characterTags ?? '', characterNaturalLanguage: data.characterNaturalLanguage ?? '', negativeTags: data.negativeTags ?? '', presets: EMOTIONS.map(([key,label]) => makePreset(key,label,'')), references: [], revision: 1, createdAt: now(), updatedAt: now() };
    return this.store.put('projects', p);
  }
  updateProject(projectId: string, input: unknown) {
    const data = projectPatchSchema.parse(input), p = this.project(projectId);
    if (data.stylePresetId) {
      const style = this.store.get<StylePreset>('styles', data.stylePresetId);
      if (!style) throw new StudioError('선택한 화풍 프리셋을 찾을 수 없습니다.', 404);
    }
    if (data.references) for (const ref of data.references) { const a = this.store.get<Asset>('assets', ref.assetId); if (!a || a.projectId !== projectId) throw new StudioError('이 캐릭터에 등록한 이미지로 레퍼런스를 선택하세요.'); }
    this.recordSnapshot(p, 'manual', '캐릭터 수정 전');
    return this.store.put('projects', { ...p, ...data, revision: p.revision + 1, updatedAt: now() });
  }
  async addReferencesFromAssets(projectId: string, input: unknown) {
    const data = addReferencesFromAssetsSchema.parse(input);
    const p = this.project(projectId);
    const uniqueIds = [...new Set(data.assetIds)];
    if (p.references.length + uniqueIds.length > 16) throw new StudioError('참고 이미지는 캐릭터당 최대 16개까지 보관할 수 있습니다.');
    const sources = uniqueIds.map(assetId => {
      const a = this.store.get<Asset>('assets', assetId);
      if (!a) throw new StudioError('레퍼런스에 추가할 이미지를 찾을 수 없습니다.', 404);
      return a;
    });
    const createdAssets: Asset[] = [];
    try {
      for (const src of sources) {
        const bytes = await readFile(this.assetPath(src.id));
        createdAssets.push(await this.saveAsset(projectId, null, bytes, 'reference', src.filename || 'reference.png', false));
      }
      const mode = data.mode ?? 'character';
      let enabledAdded = 0;
      const updated = this.store.transaction(() => {
        const current = this.project(projectId);
        if (current.references.length + createdAssets.length > 16) {
          throw new StudioError('참고 이미지는 캐릭터당 최대 16개까지 보관할 수 있습니다.');
        }
        let activeCount = current.references.filter(r => r.enabled).length;
        const nextRefs = [...current.references];
        for (const refAsset of createdAssets) {
          const enabled = activeCount < 8;
          if (enabled) { activeCount++; enabledAdded++; }
          nextRefs.push({ assetId: refAsset.id, enabled, strength: 1, fidelity: 1, mode });
        }
        return this.store.put('projects', { ...current, references: nextRefs, revision: current.revision + 1, updatedAt: now() });
      });
      return { project: updated, added: createdAssets.length, enabledAdded };
    } catch (error) {
      for (const created of createdAssets) {
        this.store.remove('assets', created.id);
        try {
          await unlink(resolveInsideDir(this.store.assetsDir, created.id + path.extname(created.url))).catch(() => {});
        } catch { /* skip unsafe asset path */ }
      }
      throw error;
    }
  }
  private deleteProjectRows(projectId: string): string[] {
    this.project(projectId);
    for (const j of this.store.list<Job>('jobs')) if (j.projectId === projectId && ['queued','waiting','running'].includes(j.status)) this.cancelJob(j.id);
    const files: string[] = [];
    for (const a of this.store.list<Asset>('assets')) {
      if (a.projectId === projectId) {
        try { files.push(this.assetPath(a.id)); } catch { /* skip malformed/unsafe asset path */ }
        this.store.remove('assets', a.id);
      }
    }
    this.store.remove('projects', projectId);
    this.store.deleteProjectSnapshots(projectId);
    return files;
  }
  deleteProject(projectId: string) {
    const files = this.store.transaction(() => this.deleteProjectRows(projectId));
    for (const file of files) { try { unlinkSync(file); } catch { /* ignore missing file */ } }
  }
  addPreset(projectId: string, input: unknown) {
    const data = presetSchema.parse(input), p = this.project(projectId);
    if (p.presets.some(x => x.key === data.key)) throw new StudioError('이미 존재하는 감정 키입니다.');
    const preset = { ...makePreset(data.key,data.label,data.prompt), ...data };
    p.presets.push(preset); p.updatedAt = now(); this.store.put('projects', p); return preset;
  }
  updatePreset(projectId: string, presetId: string, input: unknown) {
    const data = presetSchema.partial().parse(input), p = this.project(projectId), preset = this.preset(p, presetId);
    if (data.key && p.presets.some(x => x.id !== presetId && x.key === data.key)) throw new StudioError('이미 존재하는 감정 키입니다.');
    this.recordSnapshot(p, 'manual', `프리셋 ‘${preset.label}’ 수정 전`);
    Object.assign(preset, data, { revision: preset.revision + 1 }); p.updatedAt = now(); this.store.put('projects', p); return preset;
  }
  deletePreset(projectId: string, presetId: string) {
    const p = this.project(projectId), preset = this.preset(p,presetId);
    this.recordSnapshot(p, 'manual', `프리셋 ‘${preset.label}’ 삭제 전`);
    for (const j of this.store.list<Job>('jobs')) if (j.presetId === presetId && ['queued','waiting','running'].includes(j.status)) this.cancelJob(j.id);
    p.presets = p.presets.filter(x => x.id !== presetId); p.revision++; p.updatedAt = now(); this.store.put('projects', p);
  }
  deletePresets(projectId: string, options: { all?: boolean; presetIds?: string[] }) {
    return this.store.transaction(() => {
      const p = this.project(projectId);
      const targets = options.all
        ? [...p.presets]
        : [...new Set(options.presetIds ?? [])].map(presetId => this.preset(p, presetId));
      if (!targets.length) return { ok: true as const, deleted: 0 };
      const targetIds = new Set(targets.map(t => t.id));
      this.recordSnapshot(p, 'manual', options.all ? `프리셋 전체(${targets.length}개) 삭제 전` : `선택 프리셋 ${targets.length}개 삭제 전`);
      for (const j of this.store.list<Job>('jobs')) {
        if (j.projectId === projectId && targetIds.has(j.presetId) && ['queued', 'waiting', 'running'].includes(j.status)) this.cancelJob(j.id);
      }
      p.presets = p.presets.filter(x => !targetIds.has(x.id));
      p.revision++;
      p.updatedAt = now();
      this.store.put('projects', p);
      return { ok: true as const, deleted: targets.length };
    });
  }
  saveSettings(input: unknown) { const settings = settingsSchema.parse({ ...this.store.settings, ...settingsPatchSchema.parse(input) }); if (settings.width * settings.height > 4194304) throw new StudioError('이미지 크기는 최대 4 메가픽셀입니다.'); this.store.setMeta('settings', settings); return settings; }
  applyStyle(styleId: string) { const s = this.store.get<StylePreset>('styles',styleId); if (!s) throw new StudioError('그림체 프리셋을 찾을 수 없습니다.',404); return this.saveSettings({ ...pickStyleGeneration(s.generation), stylePrompt: s.stylePrompt, qualityPrompt: s.qualityPrompt, suffixPrompt: s.suffixPrompt, negativePrompt: s.negativePrompt }); }
  saveAgentPlan(input: unknown) {
    const plan = agentPlanSchema.parse(input);
    const initialProject = this.project(plan.projectId);
    const settings = this.resolveProjectSettings(initialProject);
    if (plan.targetModel !== settings.model || plan.promptContextFingerprint !== promptContextFingerprint(settings)) throw new StudioError('설계 중 모델 또는 생성 설정이 수정되었습니다. 최신 모델별 설계 자료를 다시 읽고 반영하세요.',409);
    if (!plan.design && !initialProject.design) throw new StudioError('최초 설계에는 design(외형·성격 설계)을 함께 전달하세요.');
    validatePromptPlan(plan, settings);
    if (plan.negativeTags !== undefined) validateAgentTags(plan.negativeTags);
    let characterTags: string | null = null;
    if (plan.design) {
      validateAgentTags(plan.design.naturalLanguage ?? '');
      for (const part of IDENTITY_PARTS) validateAgentTags(plan.design.identity[part].tags);
      characterTags = compileCharacterTags(plan.design);
      projectPatchSchema.parse({ characterTags });
    }
    const keys = new Set<string>();
    const allowBackground = settings.background === 'ai';
    for (const preset of plan.presets) {
      if (keys.has(preset.key)) throw new StudioError('계획에 감정 키가 중복되어 있습니다.');
      keys.add(preset.key);
      if (!allowBackground && preset.background?.trim()) throw new StudioError(`${preset.key}: 현재 배경 설정이 ‘AI 지정’이 아니므로 프리셋별 배경 태그를 작성할 수 없습니다.`);
      validateAgentTags(preset.prompt, { allowBackground });
      validateAgentTags(preset.framing ?? '', { allowBackground });
      validateAgentTags(preset.background ?? '', { allowBackground });
      validateAgentTags(preset.negativePrompt ?? '', { allowBackground });
      validateAgentTags(preset.naturalLanguage ?? '', { allowBackground });
      if (preset.width !== undefined || preset.height !== undefined) {
        const w = preset.width ?? settings.width, h = preset.height ?? settings.height;
        if (w * h > 4194304) throw new StudioError(`${preset.key}: 이미지 크기는 최대 4 메가픽셀입니다.`);
        if (!settings.allowAnlas && w * h > 1024 * 1024) throw new StudioError(`${preset.key}: 무료 할당량 범위(최대 1,048,576 픽셀, 예: 832×1216, 1216×832, 1024×1024)를 초과했습니다. 더 큰 크기를 허용하려면 설정에서 ‘무료 범위 초과 생성 허용(Anlas 사용)’을 켜 주세요.`);
      }
    }
    return this.store.transaction(() => {
      const project = this.project(plan.projectId);
      if (project.revision !== plan.sourceRevision || designSourceFingerprint(project) !== plan.sourceFingerprint) throw new StudioError('설계 중 시트나 프리셋이 수정되었습니다. 최신 캐릭터 설계 자료를 다시 읽고 반영하세요.',409);
      this.recordSnapshot(project, 'ai-plan', `AI 디자인 적용 전 (rev ${project.revision})`);
      const timestamp = now();
      if (plan.design && characterTags !== null) {
        project.characterTags = characterTags;
        project.characterNaturalLanguage = plan.design.naturalLanguage ?? '';
        project.design = { ...plan.design, naturalLanguage: plan.design.naturalLanguage ?? '', version: 1, sourceSheetHash: sourceSheetHash(project.sheet), createdAt: timestamp, promptModel: plan.targetModel, promptPolicyVersion: 1 };
      } else if (project.design) {
        project.design = { ...project.design, promptModel: plan.targetModel, promptPolicyVersion: 1 };
      }
      if (plan.negativeTags !== undefined) project.negativeTags = plan.negativeTags;
      if (plan.exportName !== undefined) project.exportName = plan.exportName;
      for (const spec of plan.presets) {
        const existing = project.presets.find(preset => preset.key === spec.key);
        if (existing) Object.assign(existing, spec, { seed: existing.seed ?? null, naturalLanguage: spec.naturalLanguage ?? '', revision: existing.revision + 1 });
        else project.presets.push({ ...makePreset(spec.key,spec.label,spec.prompt), ...spec, naturalLanguage: spec.naturalLanguage ?? '' });
      }
      project.revision++; project.updatedAt = timestamp;
      return this.store.put('projects', project);
    });
  }
  setPresetSeed(input: unknown) {
    const { projectId, presetKey, seed } = setPresetSeedSchema.parse(input);
    return this.store.transaction(() => {
      const project = this.project(projectId);
      const preset = project.presets.find(item => item.key === presetKey);
      if (!preset) throw new StudioError('프리셋을 찾을 수 없습니다.', 404);
      preset.seed = seed ?? null;
      preset.revision++;
      project.updatedAt = now();
      this.store.put('projects', project);
      return preset;
    });
  }
  updateStylePromptsByAgent(input: unknown) {
    const data = updateStylePromptsSchema.parse(input);
    if (!this.store.settings.allowAiStyleEdit) {
      throw new StudioError('현재 스튜디오 설정에서 AI 화풍 수정이 잠겨 있습니다. 사용자가 [설정 → 화풍·퀄리티 → AI가 화풍·퀄리티 수정 가능하게 허용] 체크박스를 켠 뒤에만 변경할 수 있습니다.', 403);
    }
    const current = this.store.settings;
    const next = this.saveSettings({
      ...current,
      ...(data.stylePrompt !== undefined ? { stylePrompt: data.stylePrompt } : {}),
      ...(data.qualityPrompt !== undefined ? { qualityPrompt: data.qualityPrompt } : {}),
      ...(data.suffixPrompt !== undefined ? { suffixPrompt: data.suffixPrompt } : {}),
      ...(data.negativePrompt !== undefined ? { negativePrompt: data.negativePrompt } : {}),
      ...(data.addQualityTags !== undefined ? { addQualityTags: data.addQualityTags } : {}),
    });
    let savedPreset: StylePreset | null = null;
    if (data.savePresetName) {
      savedPreset = this.store.put<StylePreset>('styles', {
        id: id(),
        name: data.savePresetName,
        stylePrompt: next.stylePrompt,
        qualityPrompt: next.qualityPrompt,
        suffixPrompt: next.suffixPrompt,
        negativePrompt: next.negativePrompt,
        generation: pickStyleGeneration(next),
      });
    }
    return { settings: next, savedPreset };
  }
  enqueueAgent(input: unknown) {
    const data = batchSchema.parse(input);
    const projects = data.projectIds ? [...new Set(data.projectIds)].map(projectId => this.project(projectId)) : this.store.list<Project>('projects');
    for (const project of projects) {
      const projectSettings = this.resolveProjectSettings(project);
      const status = designStatus(project, projectSettings.model, data.presetIds);
      if (status === 'missing') throw new StudioError(`${project.name}: 시트를 읽고 캐릭터 디자인과 생성할 프리셋을 설계한 뒤 생성하세요.`);
      if (status === 'outdated') throw new StudioError(`${project.name}: 시트가 바뀌었거나 아직 해석하지 않은 감정·프리셋, 모델·프롬프트 작성 기준 변경이 있습니다. 최신 자료로 디자인을 보완한 뒤 생성하세요.`);
      for (const preset of project.presets.filter(preset => preset.enabled && (!data.presetIds || data.presetIds.includes(preset.id)))) {
        if (!preset.interpretation?.trim() || !preset.prompt.trim()) throw new StudioError(`${project.name} · ${preset.label}: 성격에 맞는 감정 해석과 프롬프트를 먼저 작성하세요.`);
      }
    }
    return this.enqueue(data);
  }
  enqueue(input: unknown) {
    const data = uiBatchSchema.parse(input);
    const projects = data.projectIds ? [...new Set(data.projectIds)].map(pid => this.project(pid)) : this.store.list<Project>('projects');
    if (!projects.length) throw new StudioError('먼저 캐릭터를 추가하세요.');
    const active = this.store.list<Job>('jobs').filter(j => ['queued','running','waiting'].includes(j.status));
    const candidates: { p: Project; preset: Preset; refs: Reference[]; projectSettings: Settings }[] = [];
    for (const p of projects) {
      const projectSettings = this.resolveProjectSettings(p);
      if (projectSettings.background === 'transparent' && !projectSettings.model.startsWith('v5')) throw new StudioError(`${p.name}: 투명 생성은 V5에서 지원됩니다. 모델 또는 배경 설정을 바꿔 주세요.`);
      if (projectSettings.model.startsWith('v5') && (projectSettings.guidance>10||projectSettings.sampler==='ddim_v3')) throw new StudioError(`${p.name}: V5는 Guidance 0~10을 사용하며 ddim_v3 샘플러는 지원하지 않습니다. 생성 설정을 수정해 주세요.`);
      const refs = p.references.filter(x => x.enabled);
      if(refs.length>8)throw new StudioError(`${p.name}: 동시에 사용할 수 있는 참고 이미지는 최대 8개입니다.`);
      if (!projectSettings.model.startsWith('v5')) {
        if (refs.some(r => r.mode === 'outfit')) throw new StudioError(`${p.name}: 의상(Outfit) 레퍼런스는 V5에서만 지원됩니다. 모델을 V5로 바꾸거나 참조 유형을 변경하세요.`);
        if (refs.some(r => r.strength > 1)) throw new StudioError(`${p.name}: V4.5에서 참조 강도는 최대 1까지 사용할 수 있습니다. 모델을 V5로 바꾸거나 강도를 1 이하로 낮추세요.`);
      }
      for (const preset of p.presets) {
        if (!preset.enabled || (data.presetIds && !data.presetIds.includes(preset.id))) continue;
        if (!data.force && (preset.resultAssetId || preset.suppressed)) continue;
        if (active.some(j => j.projectId === p.id && j.presetId === preset.id)) continue;
        if (!preset.detachCharacterDesign && !p.characterTags.trim()) throw new StudioError(`${p.name}: 캐릭터 외형 태그가 비어 있습니다. 시트로 디자인을 설계하거나 외형 태그를 직접 작성하세요.`);
        if (!preset.prompt.trim()) throw new StudioError(`${p.name} · ${preset.label}: 감정 프리셋이 아직 비어 있습니다. 캐릭터에 맞는 표정·행동을 설계하거나 직접 작성하세요.`);
        candidates.push({ p,preset,refs,projectSettings });
      }
    }
    if (!candidates.length) return { batchId: null, queued: 0, message: '추가할 작업이 없습니다. 기존 이미지는 직접 재생성할 수 있습니다.' };
    const resolveSettings = (base: Settings, preset: Preset): Settings => ({ ...base, width: preset.width ?? base.width, height: preset.height ?? base.height });
    for (const { preset, projectSettings } of candidates) { const s = resolveSettings(projectSettings, preset); if (s.width * s.height > 4194304) throw new StudioError(`${preset.label}: 이미지 크기는 최대 4 메가픽셀입니다.`); }
    if (candidates.some(x => !isFreeEligible(resolveSettings(x.projectSettings, x.preset), false) && !x.projectSettings.allowAnlas)) throw new StudioError('현재 해상도·스텝 설정은 Anlas를 사용할 수 있습니다. 무료 조건으로 바꾸거나 설정에서 Anlas 사용을 켜 주세요.');
    if (candidates.some(x => x.refs.length > 0 && !x.projectSettings.allowAnlas) && !data.confirmReferenceAnlas) throw new StudioError('레퍼런스 생성에는 Anlas가 사용됩니다. 확인 후 진행하거나 설정에서 Anlas 사용을 켜 주세요.');
    const batchId = id();
    this.store.transaction(() => { for (const { p,preset,refs,projectSettings } of candidates) {
      if (data.force && preset.suppressed) { preset.suppressed = false; this.store.put('projects',p); }
      const jobSettings: Settings = { ...resolveSettings(projectSettings, preset), ...(refs.length > 0 && data.confirmReferenceAnlas ? { allowAnlas: true } : {}) };
      this.store.put<Job>('jobs',{ id: id(), batchId, projectId:p.id,presetId:preset.id,projectName:p.name,presetLabel:preset.label,status:'queued',createdAt:now(),projectRevision:p.revision,presetRevision:preset.revision,settings:jobSettings,...composePrompt(jobSettings,p,preset),references:refs.map(r=>({...r})),seed:preset.seed ?? projectSettings.seed ?? randomInt(0,4294967296) });
    } this.store.paused = false; });
    return { batchId, queued: candidates.length };
  }
  pause() { this.store.paused = true; return { paused: true }; }
  resume() { for (const j of this.store.list<Job>('jobs')) if (j.status === 'waiting') this.store.put('jobs',{...j,status:'queued',error:undefined}); this.nextRun = 0; this.store.paused = false; return { paused: false }; }
  cancelJob(jobId: string) { const j = this.store.get<Job>('jobs',jobId); if (!j) throw new StudioError('작업을 찾을 수 없습니다.',404); if (['completed','cancelled'].includes(j.status)) return j; this.store.put('jobs',{...j,status:'cancelled',completedAt:now()}); if (j.status === 'running') this.abort?.abort(); return this.store.get<Job>('jobs',jobId); }
  deleteJob(jobId: string) {
    const j = this.store.get<Job>('jobs', jobId);
    if (!j) throw new StudioError('작업을 찾을 수 없습니다.', 404);
    if (j.status === 'running') this.abort?.abort();
    this.store.remove('jobs', jobId);
    return { ok: true as const, deleted: 1 };
  }
  clearJobs(options: { scope: 'all' | 'active' | 'history' | 'project' | 'folder'; projectId?: string; folderId?: string | null }) {
    return this.store.transaction(() => {
      const allJobs = this.store.list<Job>('jobs');
      let targets: Job[] = [];
      if (options.scope === 'all') {
        targets = allJobs;
      } else if (options.scope === 'active') {
        targets = allJobs.filter(j => ['queued', 'waiting', 'running'].includes(j.status));
      } else if (options.scope === 'history') {
        targets = allJobs.filter(j => ['completed', 'failed', 'cancelled', 'uncertain'].includes(j.status));
      } else if (options.scope === 'project') {
        if (!options.projectId) throw new StudioError('삭제할 캐릭터 ID를 지정하세요.');
        targets = allJobs.filter(j => j.projectId === options.projectId);
      } else if (options.scope === 'folder') {
        const targetFolder = options.folderId ?? null;
        if (targetFolder !== null) this.folder(targetFolder);
        const folderProjectIds = new Set(this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === targetFolder).map(p => p.id));
        targets = allJobs.filter(j => folderProjectIds.has(j.projectId));
      }
      let abortRunning = false;
      for (const job of targets) {
        if (job.status === 'running') abortRunning = true;
        this.store.remove('jobs', job.id);
      }
      if (abortRunning) this.abort?.abort();
      return { ok: true as const, deleted: targets.length };
    });
  }
  retryJob(jobId: string) { const j = this.store.get<Job>('jobs',jobId); if (!j) throw new StudioError('작업을 찾을 수 없습니다.',404); if (['running','queued','waiting'].includes(j.status)) throw new StudioError('이미 대기 중이거나 실행 중입니다.'); return this.enqueue({projectIds:[j.projectId],presetIds:[j.presetId],force:true,confirmReferenceAnlas:j.references.length>0}); }
  async checkAccount(accountId: string) {
    try { const s = await this.subscription(this.store.token(accountId)); this.store.updateAccount(accountId,{active:s.active,tier:s.tier,quota:s.quota,unavailable:s.unavailable,anlas:s.anlas,status:!s.active ? 'invalid' : s.unavailable ? 'exhausted' : 'ready',checkedAt:now(),error:undefined}); }
    catch (e) { this.store.updateAccount(accountId,{status:e instanceof NovelAIError && e.kind === 'auth' ? 'invalid' : 'error',checkedAt:now(),error:e instanceof Error ? e.message : '사용량 조회 실패'}); }
    return this.store.accounts().find(x=>x.id===accountId)!;
  }
  private async chooseAccount(job: Job): Promise<Account | null> {
    const current = this.store.meta<string>('activeAccountId');
    const enabled = this.store.accounts().filter(a=>a.enabled).sort((a,b) => a.id===current ? -1 : b.id===current ? 1 : a.priority-b.priority);
    const candidates = job.settings.autoSwitchAccounts ? enabled : enabled.filter(a=>a.id===current).slice(0,1);
    for (let account of candidates) {
      account = await this.checkAccount(account.id);
      if (account.status === 'error') throw new StudioError(`${account.name}: 할당량을 확인하지 못했습니다. 계정 상태를 확인한 뒤 재개하세요.`);
      if (!account.active || account.tier !== 3 || account.status === 'invalid') continue;
      if (job.settings.model.startsWith('v5') && !job.settings.allowAnlas) {
        if (account.quota === null) throw new StudioError(`${account.name}: V5 잔량을 확인하지 못했습니다.`);
        if (account.unavailable || account.quota < Math.max(1,job.settings.minQuotaPercent)) continue;
      }
      this.store.setMeta('activeAccountId',account.id); return account;
    }
    return null;
  }
  async tick() {
    if (this.closed || this.busy || this.store.paused || Date.now() < this.nextRun) return;
    const job = this.store.list<Job>('jobs').find(j=>j.status==='queued'); if (!job) return;
    this.busy=true;
    try {
      const project = this.store.get<Project>('projects',job.projectId), preset = project?.presets.find(p=>p.id===job.presetId);
      if (!project || !preset || !preset.enabled || preset.suppressed) { this.store.put('jobs',{...job,status:'cancelled',completedAt:now()}); return; }
      // Each queued request keeps its start-of-batch settings; manual changes are never silently overwritten.
      if (project.revision!==job.projectRevision || preset.revision!==job.presetRevision) { this.store.put('jobs',{...job,status:'failed',error:'예약 후 설정이 수정되었습니다. 최신 설정으로 직접 재생성하세요.',completedAt:now()}); return; }
      const account = await this.chooseAccount(job);
      if (this.store.get<Job>('jobs',job.id)?.status !== 'queued') return;
      if (!account) { this.store.put('jobs',{...job,status:'waiting',error:'사용 가능한 Opus 계정 또는 할당량이 없습니다. 계정을 확인한 뒤 재개하세요.'}); this.store.paused=true; return; }
      const refs = await Promise.all(job.references.map(async r=>({data:await readFile(this.assetPath(r.assetId)),strength:r.strength,fidelity:r.fidelity,mode:r.mode,preferSameOutfit:r.preferSameOutfit})));
      if (this.store.paused || this.store.get<Job>('jobs',job.id)?.status !== 'queued') return;
      this.abort=new AbortController();
      this.store.put('jobs',{...job,status:'running',startedAt:now(),accountId:account.id});
      const result=await this.generate({token:this.store.token(account.id),settings:job.settings,prompt:job.prompt,negativePrompt:job.negativePrompt,seed:job.seed,references:refs,signal:this.abort.signal});
      const afterGen = this.store.get<Job>('jobs',job.id);
      if (this.closed || !afterGen || afterGen.status==='cancelled') return;
      const latest = this.store.get<Project>('projects',job.projectId), latestPreset=latest?.presets.find(x=>x.id===job.presetId);
      if (!latest || !latestPreset) { this.store.put('jobs',{...afterGen,status:'cancelled',completedAt:now()}); return; }
      const stale=latest.revision!==job.projectRevision || latestPreset.revision!==job.presetRevision || latestPreset.suppressed;
      const asset=await this.saveAsset(job.projectId,job.presetId,result.buffer,'generated',`${job.presetLabel}.png`,!stale,{prompt:job.prompt,negativePrompt:job.negativePrompt,seed:job.seed,settings:job.settings,accountId:account.id},stale,{projectRevision:job.projectRevision,presetRevision:job.presetRevision,jobId:job.id});
      const afterSave = this.store.get<Job>('jobs',job.id);
      if(!afterSave || afterSave.status==='cancelled')return;
      this.store.put('jobs',{...afterSave,status:'completed',assetId:asset.id,completedAt:now(),...(asset.stale?{error:'생성 중 수동 수정이 있어 이전 결과를 기록에만 보관했습니다.'}:{})});
    } catch(e) {
      const currentJob = this.store.get<Job>('jobs',job.id);
      if (!this.closed && currentJob && currentJob.status!=='cancelled') {
        const kind=e instanceof NovelAIError?e.kind:'invalid';
        let status: Job['status'] = kind==='uncertain'?'uncertain':kind==='rate_limit'||kind==='quota'||kind==='server'||e instanceof StudioError?'waiting':'failed';
        this.store.put('jobs',{...currentJob,status,error:e instanceof Error?e.message:'생성에 실패했습니다.',completedAt:status==='waiting'?undefined:now()});
        // Definite quota failures may rotate on the next dispatch; unknown outcomes never auto-retry.
        if (kind==='quota' && job.settings.autoSwitchAccounts) {
          const failedAccountId=currentJob.accountId ?? this.store.meta<string>('activeAccountId');
          if(failedAccountId && this.store.get('accounts',failedAccountId))this.store.updateAccount(failedAccountId,{unavailable:true,status:'exhausted',quota:0});
          const activeId=this.store.meta<string>('activeAccountId');
          const healthy=this.store.accounts().filter(a=>a.enabled&&a.id!==failedAccountId&&a.status!=='invalid'&&a.status!=='exhausted');
          const next=healthy.find(a=>a.id===activeId) ?? healthy.sort((a,b)=>a.priority-b.priority)[0];
          if(next){this.store.setMeta('activeAccountId',next.id);this.store.put('jobs',{...this.store.get<Job>('jobs',job.id)!,status:'queued'});}else this.store.paused=true;
        } else if (['waiting','uncertain'].includes(status)) this.store.paused=true;
      }
    } finally { this.abort=undefined; this.busy=false; this.nextRun=Date.now()+job.settings.delayMs; }
  }
  assetPath(assetId: string) {
    const a=this.store.get<Asset>('assets',assetId);
    if(!a)throw new StudioError('이미지를 찾을 수 없습니다.',404);
    const ext=path.extname(a.url).toLowerCase();
    if(!UUID_PATTERN.test(a.id)||!ALLOWED_IMAGE_EXTENSIONS.has(ext))throw new StudioError('허용되지 않은 이미지 파일 경로입니다.',400);
    return resolveInsideDir(this.store.assetsDir,`${a.id}${ext}`);
  }
  async saveAsset(projectId:string,presetId:string|null,buffer:Buffer,kind:Asset['kind'],filename:string,attach=true,generation?:Asset['generation'],stale=false,guard?:{projectRevision:number;presetRevision:number;jobId:string}):Promise<Asset> {
    const p=this.project(projectId); if(presetId)this.preset(p,presetId);
    const meta=await sharp(buffer,{limitInputPixels:40000000}).metadata();
    if(!['png','webp','jpeg'].includes(meta.format??'')||!meta.width||!meta.height||meta.width*meta.height>40000000)throw new StudioError('PNG, WebP, JPEG 이미지만 사용할 수 있습니다.');
    const assetId=id(),ext=meta.format==='jpeg'?'.jpg':'.'+meta.format;
    const safeFilename=(filename.replaceAll('\\','/').replace(/[\x00-\x1f]/gu,'').split('/').pop()||'').slice(0,255)||`image${ext}`;
    const diskPath=resolveInsideDir(this.store.assetsDir,assetId+ext);
    const a:Asset={id:assetId,projectId,presetId,filename:safeFilename,mime:`image/${meta.format}`,width:meta.width,height:meta.height,size:buffer.length,createdAt:now(),kind,url:`/assets-store/${assetId}${ext}`,generation,stale};
    await writeFile(diskPath,buffer,{flag:'wx'});
    try{this.store.transaction(()=>{
      const current=this.project(projectId),preset=presetId?current.presets.find(x=>x.id===presetId):undefined;
      if(guard&&(!preset||preset.suppressed||current.revision!==guard.projectRevision||preset.revision!==guard.presetRevision||this.store.get<Job>('jobs',guard.jobId)?.status!=='running')){a.stale=true;attach=false;}
      this.store.put('assets',a);
      if(attach&&preset){preset.resultAssetId=a.id;preset.suppressed=false;if(kind!=='generated')preset.revision++;current.updatedAt=now();this.store.put('projects',current);}
    });}catch(error){await unlink(diskPath).catch(()=>{});throw error;}return a;
  }
  selectAsset(assetId:string) {const a=this.store.get<Asset>('assets',assetId);if(!a||!a.presetId)throw new StudioError('감정 프리셋에 속한 이미지가 아닙니다.');const p=this.project(a.projectId),preset=this.preset(p,a.presetId);preset.resultAssetId=a.id;preset.suppressed=false;preset.revision++;this.store.put('projects',p);return a;}
  async deleteAsset(assetId:string) {
    const a=this.store.get<Asset>('assets',assetId);if(!a)throw new StudioError('이미지를 찾을 수 없습니다.',404);const file=this.assetPath(assetId),p=this.store.get<Project>('projects',a.projectId);
    if(p){for(const preset of p.presets)if(preset.resultAssetId===assetId){preset.resultAssetId=null;preset.suppressed=true;preset.revision++;for(const j of this.store.list<Job>('jobs'))if(j.presetId===preset.id&&['queued','running','waiting'].includes(j.status))this.cancelJob(j.id);}const nextRefs=p.references.filter(r=>r.assetId!==assetId);if(nextRefs.length!==p.references.length){p.references=nextRefs;p.revision++;}this.store.put('projects',p);}
    this.store.remove('assets',assetId);await unlink(file).catch(()=>{});
  }
  async deleteAssets(assetIds: readonly string[]) {
    if (!Array.isArray(assetIds) || assetIds.length < 1 || assetIds.length > 1000 || assetIds.some(assetId => typeof assetId !== 'string' || !assetId.trim() || assetId.length > 160)) throw new StudioError('삭제할 이미지 ID를 1~1000개 지정하세요.');
    const unique = [...new Set(assetIds)];
    // Validate the entire selection before any image, selected result, or queued job is changed.
    for (const assetId of unique) if (!this.store.get<Asset>('assets',assetId)) throw new StudioError('이미지를 찾을 수 없습니다. 선택을 새로고침한 뒤 다시 시도하세요.',404);
    for (const assetId of unique) await this.deleteAsset(assetId);
    return { deleted: unique, count: unique.length };
  }
  async importFile(filename:string,buffer:Buffer,folderId?:string|null) {
    const destination = folderIdSchema.parse(folderId ?? null);
    if(destination)this.folder(destination);
    const result=await parseImport(filename,buffer),projects:Project[]=[],styles:StylePreset[]=[];
    // SDStudio scene names are free text; our export keys are stable ASCII identifiers.
    // Validate the entire metadata payload before creating any project.
    const prepared=result.projects.map(spec=>{
      const data=projectCreateSchema.parse({name:spec.name,exportName:spec.exportName||spec.name,folderId:destination,sheet:spec.sheet,characterTags:spec.characterTags??'',negativeTags:spec.negativeTags??''});
      const keyMap=new Map<string,string>(),used=new Set<string>();
      const presets=spec.presets?.map((item,index)=>{
        const original=item.key;
        let key=/^[a-z][a-z0-9_\-]{0,79}$/.test(original)?original:EMOTIONS.find(([,label])=>label===original)?.[0]??`scene_${String(index+1).padStart(3,'0')}`;
        const base=key;let suffix=2;while(used.has(key))key=`${base.slice(0,72)}_${suffix++}`;
        used.add(key);if(!keyMap.has(original))keyMap.set(original,key);
        if(key!==original)result.warnings.push(`${spec.name}: 감정 키 “${original}”을 “${key}”로 가져왔습니다. 원본 이름과 파일은 보관됩니다.`);
        return presetSchema.parse({...item,key});
      });
      return {spec,data,keyMap,presets};
    });
    // Preserve the original import separately; imports never mutate the active style or execute jobs.
    if(destination)this.folder(destination);
    const baseImportName=(filename.replaceAll('\\','/').split('/').pop()||'import').replace(/[^\p{L}\p{N}._ -]/gu,'_').slice(0,120)||'import';
    const importPath=resolveInsideDir(this.store.importsDir,`${id()}-${baseImportName}`);
    await writeFile(importPath,buffer,{flag:'wx'});
    // Recheck after IO, then create all metadata without yielding. Deleting the folder later
    // safely moves every imported character to unfiled; no stale local copy restores it.
    let created: { p: Project; spec: (typeof prepared)[number]['spec']; keyMap: Map<string,string> }[];
    try{created=this.store.transaction(()=>{
      if(destination)this.folder(destination);
      for(const s of result.styles)styles.push(this.store.put('styles',{...s,id:id()}));
      return prepared.map(({spec,data,keyMap,presets})=>{
        const p=this.createProject(data);
        if(presets?.length)p.presets=presets.map(item=>({...makePreset(item.key,item.label,item.prompt),...item}));
        p.source=spec.source??filename;p.importWarnings=result.warnings;this.store.put('projects',p);
        return {p,spec,keyMap};
      });
    });}catch(error){await unlink(importPath).catch(()=>{});throw error;}
    for (const {p,spec,keyMap} of created){
      if(spec.raw!==undefined)await writeFile(resolveInsideDir(this.store.importsDir,`${p.id}.json`),JSON.stringify(spec.raw,null,2));
      for(const img of spec.images??[]){try{const preset=p.presets.find(x=>x.key===(keyMap.get(img.presetKey??'')??img.presetKey));await this.saveAsset(p.id,preset?.id??null,img.buffer,img.kind??'imported',img.filename,false);}catch(e){result.warnings.push(`${img.filename}: ${e instanceof Error?e.message:'이미지 저장 실패'}`);}}
      projects.push(this.project(p.id));
    }
    return {projects,styles:styles.map(({raw:_,...s})=>s),warnings:result.warnings};
  }
  async export(input:unknown) {
    const options:ExportOptions=exportSchema.parse(input),settings=this.store.settings;
    const keyFilter = options.presetKeys ? new Set(options.presetKeys.map(k => k.trim().toLowerCase())) : null;
    const items=this.store.list<Project>('projects').filter(p=>!options.projectIds||options.projectIds.includes(p.id)).flatMap(project=>project.presets.flatMap(preset=>{
      if(options.presetIds&&!options.presetIds.includes(preset.id))return[];
      if(keyFilter&&!keyFilter.has(preset.key.toLowerCase())&&!keyFilter.has(preset.label.trim().toLowerCase()))return[];
      const asset=preset.resultAssetId?this.store.get<Asset>('assets',preset.resultAssetId):undefined;
      if(!asset||(options.assetIds&&!options.assetIds.includes(asset.id)))return[];
      return [{asset,project,preset,filePath:this.assetPath(asset.id)}];
    }));
    if(!items.length)throw new StudioError('내보낼 현재 이미지가 없습니다.');
    return createExport(items,{quality:settings.exportQuality,maxSide:settings.exportMaxSide,...options},this.store.exportsDir);
  }
  async exportFolderBundle(folderId: string | null) {
    const folder = folderId ? this.folder(folderId) : null;
    const folderName = folder ? folder.name : '미분류';
    const projects = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
    if (!projects.length) throw new StudioError('이 폴더에 내보낼 캐릭터가 없습니다.');
    const sanitize = (raw: string, fallback: string) => {
      let safe = (raw || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').replace(/[. ]+$/u, '').trim();
      if (!safe || safe === '.' || safe === '..') safe = fallback;
      if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(safe)) safe = `_${safe}`;
      while (Buffer.byteLength(safe, 'utf8') > 100) safe = [...safe].slice(0, -1).join('');
      return safe || fallback;
    };
    const MAX_BUNDLE_BYTES = 500 * 1024 * 1024;
    let totalBytes = 0;
    const zip = new AdmZip();
    const addEntry = (entryName: string, data: Buffer) => {
      totalBytes += data.length;
      if (totalBytes > MAX_BUNDLE_BYTES) {
        throw new StudioError('폴더 백업 용량이 500 MB를 넘습니다.', 413);
      }
      zip.addFile(entryName, data);
    };
    const appliedStyle = folder?.stylePresetId ? this.store.get<StylePreset>('styles', folder.stylePresetId) ?? null : null;
    const safeStyle = appliedStyle ? (({ raw: _, ...rest }) => rest)(appliedStyle) : null;
    addEntry('folder.json', Buffer.from(JSON.stringify({
      exportedAt: now(),
      folder: folder ?? { id: null, name: folderName },
      stylePreset: safeStyle,
      characterCount: projects.length,
    }, null, 2), 'utf8'));
    const usedDirNames = new Set<string>();
    for (const p of projects) {
      const baseDir = sanitize(p.exportName || p.name, p.id);
      let dir = baseDir;
      let suffix = 2;
      while (usedDirNames.has(dir.toLowerCase())) dir = `${baseDir}_${suffix++}`;
      usedDirNames.add(dir.toLowerCase());
      addEntry(`${dir}/character.json`, Buffer.from(JSON.stringify(p, null, 2), 'utf8'));
      if (p.sheet?.trim()) {
        addEntry(`${dir}/sheet.txt`, Buffer.from(p.sheet, 'utf8'));
      }
      const usedImageNames = new Set<string>();
      for (const preset of p.presets) {
        if (!preset.resultAssetId) continue;
        const asset = this.store.get<Asset>('assets', preset.resultAssetId);
        if (!asset) continue;
        try {
          const buf = await readFile(this.assetPath(asset.id));
          const ext = path.extname(asset.url).toLowerCase();
          if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) continue;
          const baseImg = sanitize(preset.key, preset.id);
          let imgName = baseImg;
          let imgSuffix = 2;
          while (usedImageNames.has(imgName.toLowerCase())) imgName = `${baseImg}_${imgSuffix++}`;
          usedImageNames.add(imgName.toLowerCase());
          addEntry(`${dir}/images/${imgName}${ext}`, buf);
        } catch { /* skip missing asset file */ }
      }
      for (let i = 0; i < p.references.length; i++) {
        const ref = p.references[i]!;
        const asset = this.store.get<Asset>('assets', ref.assetId);
        if (!asset) continue;
        try {
          const buf = await readFile(this.assetPath(asset.id));
          const ext = path.extname(asset.url).toLowerCase();
          if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) continue;
          addEntry(`${dir}/references/ref_${i + 1}${ext}`, buf);
        } catch { /* skip missing reference file */ }
      }
    }
    return {
      filename: `${sanitize(folderName, 'folder')}-full-backup.zip`,
      buffer: zip.toBuffer(),
    };
  }
  async close() { this.closed=true;if(this.timer)clearInterval(this.timer);this.abort?.abort();while(this.busy)await new Promise(r=>setTimeout(r,25)); }
}
