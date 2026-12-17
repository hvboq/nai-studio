import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS, type Settings, type Account, type Project, type ProjectFolder, type ProjectSnapshot, type LlmProfile, type LlmProviderKind, type LlmServiceTier, type LlmReasoningEffort, type GeminiSafetyThreshold, type LlmRunState, type RisuPromptPreset, type RisuPromptPresetSummary, type Asset, type Job, type StylePreset, type GuideModule, type StudioState } from '../shared/types.js';
import { DEFAULT_GUIDE_MODULES } from './design-workflow.js';
import { BUILTIN_RISU_PRESET_ID, loadBuiltinRisuPreset } from './risup.js';

type Table = 'projects' | 'folders' | 'assets' | 'jobs' | 'accounts' | 'styles' | 'modules';
type StoredAccount = Account & { encryptedToken: string };
type StoredLlmProfile = LlmProfile & { encryptedApiKey: string };
const tables: Table[] = ['projects', 'folders', 'assets', 'jobs', 'accounts', 'styles', 'modules'];
export const id = () => randomUUID();
export const now = () => new Date().toISOString();

function masterKey(dir: string): Buffer {
  const windows = process.platform === 'win32';
  const filename = path.join(dir, windows ? 'vault.dpapi' : 'vault.key');
  function dpapi(value: Buffer, operation: 'Protect' | 'Unprotect') {
    const script = `Add-Type -AssemblyName System.Security; $v=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $r=[Security.Cryptography.ProtectedData]::${operation}($v,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($r))`;
    return Buffer.from(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: value.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim(), 'base64');
  }
  const readExisting = () => {
    const data = readFileSync(filename);
    const unwrapped = windows ? dpapi(data, 'Unprotect') : data;
    if (unwrapped.length !== 32) throw new Error('보안 키 파일이 손상되었습니다.');
    return unwrapped;
  };
  if (existsSync(filename)) return readExisting();
  const key = randomBytes(32);
  try {
    writeFileSync(filename, windows ? dpapi(key, 'Protect') : key, { mode: 0o600, flag: 'wx' });
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return readExisting();
  }
}

export class Store {
  readonly db: DatabaseSync;
  readonly assetsDir: string;
  readonly exportsDir: string;
  readonly importsDir: string;
  stateVersion = 1;
  private cachedStateJson: string | null = null;
  private readonly key: Buffer;
  constructor(readonly dataDir: string, key?: Buffer) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.assetsDir = path.join(dataDir, 'assets'); this.exportsDir = path.join(dataDir, 'exports'); this.importsDir = path.join(dataDir, 'imports');
    for (const dir of [this.assetsDir, this.exportsDir, this.importsDir]) mkdirSync(dir, { recursive: true });
    this.key = key ?? masterKey(dataDir);
    this.db = new DatabaseSync(path.join(dataDir, 'studio.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    for (const t of tables) this.db.exec(`CREATE TABLE IF NOT EXISTS ${t} (id TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS snapshots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, folder_id TEXT, batch_id TEXT, source TEXT NOT NULL, created_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_snapshots_project ON snapshots(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_snapshots_batch ON snapshots(batch_id);
      CREATE TABLE IF NOT EXISTS llm_profiles (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS llm_runs (id TEXT PRIMARY KEY, started_at TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_llm_runs_started ON llm_runs(started_at DESC);
      CREATE TABLE IF NOT EXISTS risu_presets (id TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    if (!this.meta('settings')) this.setMeta('settings', DEFAULT_SETTINGS);
    if (this.meta('paused') === undefined) this.setMeta('paused', true);
    if (!this.meta<boolean>('removedObsoleteTagGuideModuleV1')) {
      this.remove('modules', 'builtin-tag-guide');
      this.setMeta('removedObsoleteTagGuideModuleV1', true);
    }
    for (const def of DEFAULT_GUIDE_MODULES) {
      const existing = this.get<GuideModule>('modules', def.id);
      if (!existing) {
        const ts = now();
        this.put<GuideModule>('modules', { ...def, createdAt: ts, updatedAt: ts });
      } else if (def.id === 'builtin-design-workflow') {
        let nextContent = existing.content;
        let nextDesc = existing.description;
        let dirty = false;
        if (nextContent.includes("Preserve the user's chosen style and framing.")) {
          nextContent = nextContent.replace("Preserve the user's chosen style and framing.", "Preserve the user's chosen style and background, while choosing framing and image dimensions individually per preset via presets[].framing, presets[].width, and presets[].height.");
          dirty = true;
        }
        const ageSentence = ' Small stature does not imply a child; if age is unstated, record an appropriate adult presentation without fabricating an age tag.';
        if (nextContent.includes(ageSentence)) {
          nextContent = nextContent.replace(ageSentence, '');
          dirty = true;
        }
        if (!nextContent.includes('detachCharacterDesign') && nextContent.includes('Distinguish stable eye structure from gaze, eyelid opening, brows and tears.')) {
          nextContent = nextContent.replace(
            'Distinguish stable eye structure from gaze, eyelid opening, brows and tears.',
            'Distinguish stable eye structure from gaze, eyelid opening, brows and tears. For any preset that needs a different outfit, undressed/NSFW state, multi-character scene, or standalone prompt that would clash with the shared character outfit/tags, set presets[].detachCharacterDesign to true and write the complete standalone tags/prose in that preset (global studio style/quality/background still apply).',
          );
          dirty = true;
        }
        if (nextDesc === 'AI가 시트를 읽고 외형·눈·감정 프리셋을 설계할 때 따르는 핵심 내장 지침입니다. 직접 수정하거나 기본값으로 복원할 수 있습니다.') {
          nextDesc = def.description;
          dirty = true;
        }
        if (dirty) {
          this.put<GuideModule>('modules', { ...existing, description: nextDesc, content: nextContent, updatedAt: now() });
        }
      }
    }
    if (!this.getRisuPreset(BUILTIN_RISU_PRESET_ID)) {
      const builtinPreset = loadBuiltinRisuPreset();
      if (builtinPreset) {
        const hasAnyEnabled = this.listRisuPresets().some(p => p.enabled);
        this.putRisuPreset({ ...builtinPreset, enabled: !hasAnyEnabled });
      }
    }
    for (const j of this.list<Job>('jobs')) if (j.status === 'running') this.put('jobs', { ...j, status: 'uncertain', error: '앱이 종료되어 생성 결과를 확인하지 못했습니다. 확인 후 직접 재시도하세요.' });
    if (!this.meta<boolean>('migratedExistingImageBackgroundsV1')) {
      for (const proj of this.list<Project>('projects')) {
        let changed = false;
        const nextPresets = proj.presets.map(preset => {
          if (preset.resultAssetId && !preset.background) {
            changed = true;
            return { ...preset, background: 'white background' };
          }
          return preset;
        });
        if (changed) this.put('projects', { ...proj, presets: nextPresets });
      }
      for (const style of this.list<StylePreset>('styles')) {
        if (style.generation && !style.generation.background) {
          this.put('styles', { ...style, generation: { ...style.generation, background: 'white' } });
        }
      }
      this.setMeta('migratedExistingImageBackgroundsV1', true);
    }
    for (const row of this.db.prepare('SELECT id, started_at, value FROM llm_runs').all() as { id: string; started_at: string; value: string }[]) {
      const run = JSON.parse(row.value) as LlmRunState;
      if (run.status === 'running') {
        const remaining = (run.targetProjectIds ?? []).filter(pid => !(run.completedProjectIds ?? []).includes(pid)).length;
        const recovered: LlmRunState = {
          ...run,
          status: 'interrupted',
          completedAt: now(),
          resumable: remaining > 0,
          steps: [...(run.steps ?? []), { at: now(), kind: 'info', summary: remaining > 0 ? `절전 또는 서버 재시작으로 중단되었어요. ‘이어서 진행’으로 남은 ${remaining}명부터 바로 재개할 수 있어요.` : '절전 또는 서버 재시작으로 중단되었어요.' }],
        };
        this.db.prepare('UPDATE llm_runs SET value=? WHERE id=?').run(JSON.stringify(recovered), row.id);
      }
    }
    this.setMeta('paused', true);
  }
  meta<T = unknown>(key: string): T | undefined { const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined; return row ? JSON.parse(row.value) as T : undefined; }
  private bumpVersion() { this.stateVersion++; this.cachedStateJson = null; }
  setMeta(key: string, value: unknown) { this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); this.bumpVersion(); }
  list<T>(table: Table): T[] { return (this.db.prepare(`SELECT value FROM ${table} ORDER BY rowid`).all() as { value: string }[]).map(r => JSON.parse(r.value) as T); }
  get<T>(table: Table, key: string): T | undefined { const row = this.db.prepare(`SELECT value FROM ${table} WHERE id=?`).get(key) as { value: string } | undefined; return row ? JSON.parse(row.value) as T : undefined; }
  put<T extends { id: string }>(table: Table, value: T) { this.db.prepare(`INSERT INTO ${table}(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value`).run(value.id, JSON.stringify(value)); this.bumpVersion(); return value; }
  remove(table: Table, key: string) { this.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(key); this.bumpVersion(); }
  transaction<T>(fn: () => T): T { this.db.exec('BEGIN IMMEDIATE'); try { const v = fn(); this.db.exec('COMMIT'); return v; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  get settings(): Settings { return { ...DEFAULT_SETTINGS, ...this.meta<Settings>('settings') }; }
  get paused() { return this.meta<boolean>('paused') ?? true; }
  set paused(value: boolean) { this.setMeta('paused', value); }
  encrypt(value: string) { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', this.key, iv); const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64'); }
  decrypt(value: string) { const b = Buffer.from(value, 'base64'); const cipher = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12)); cipher.setAuthTag(b.subarray(12, 28)); return Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString('utf8'); }
  addAccount(name: string, token: string): Account {
    if (this.list<StoredAccount>('accounts').some(a => this.decrypt(a.encryptedToken) === token)) throw new Error('이미 등록된 API 토큰입니다.');
    const account: StoredAccount = { id: id(), name, tokenHint: `••••${token.slice(-4)}`, enabled: true, priority: this.list('accounts').length, active: null, tier: null, quota: null, unavailable: false, anlas: null, status: 'unchecked', encryptedToken: this.encrypt(token) };
    this.put('accounts', account); if (!this.meta('activeAccountId')) this.setMeta('activeAccountId', account.id); const { encryptedToken: _, ...safe } = account; return safe;
  }
  token(accountId: string) { const a = this.get<StoredAccount>('accounts', accountId); if (!a) throw new Error('계정을 찾을 수 없습니다.'); return this.decrypt(a.encryptedToken); }
  updateAccount(accountId: string, patch: Partial<Account>) { const old = this.get<StoredAccount>('accounts', accountId); if (!old) throw new Error('계정을 찾을 수 없습니다.'); this.put('accounts', { ...old, ...patch, id: old.id, encryptedToken: old.encryptedToken }); }
  accounts(): Account[] { return this.list<StoredAccount>('accounts').map(({ encryptedToken: _, ...a }) => a); }
  state(): StudioState { return { settings: this.settings, projects: this.list<Project>('projects'), folders: this.list<ProjectFolder>('folders'), assets: this.list<Asset>('assets'), jobs: this.list<Job>('jobs'), accounts: this.accounts(), styles: this.list<StylePreset>('styles').map(({ raw: _, ...s }) => s), modules: this.list<GuideModule>('modules'), paused: this.paused, activeAccountId: this.meta<string>('activeAccountId') ?? null }; }
  serializedState(): string { if (!this.cachedStateJson) this.cachedStateJson = JSON.stringify(this.state()); return this.cachedStateJson; }
  addSnapshot(snap: ProjectSnapshot, maxPerProject = 25) {
    this.db.prepare('INSERT INTO snapshots(id,project_id,folder_id,batch_id,source,created_at,value) VALUES(?,?,?,?,?,?,?)')
      .run(snap.id, snap.projectId, snap.folderId ?? null, snap.batchId ?? null, snap.source, snap.createdAt, JSON.stringify(snap));
    // Keep up to maxPerProject recent snapshots per character (prioritizing latest ai-plan/checkpoint if trimming)
    const rows = this.db.prepare('SELECT id, source FROM snapshots WHERE project_id=? ORDER BY created_at DESC, rowid DESC').all(snap.projectId) as { id: string; source: string }[];
    if (rows.length > maxPerProject) {
      const keep = new Set(rows.slice(0, maxPerProject).map(r => r.id));
      const latestAi = rows.find(r => r.source === 'ai-plan');
      if (latestAi) keep.add(latestAi.id);
      for (const row of rows) if (!keep.has(row.id)) this.db.prepare('DELETE FROM snapshots WHERE id=?').run(row.id);
    }
    return snap;
  }
  getSnapshot(snapshotId: string): ProjectSnapshot | undefined {
    const row = this.db.prepare('SELECT value FROM snapshots WHERE id=?').get(snapshotId) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as ProjectSnapshot : undefined;
  }
  listProjectSnapshots(projectId: string): ProjectSnapshot[] {
    return (this.db.prepare('SELECT value FROM snapshots WHERE project_id=? ORDER BY created_at DESC, rowid DESC').all(projectId) as { value: string }[])
      .map(r => JSON.parse(r.value) as ProjectSnapshot);
  }
  listBatchSnapshots(batchId: string): ProjectSnapshot[] {
    return (this.db.prepare('SELECT value FROM snapshots WHERE batch_id=? ORDER BY created_at DESC, rowid DESC').all(batchId) as { value: string }[])
      .map(r => JSON.parse(r.value) as ProjectSnapshot);
  }
  listSnapshotsByProjectIds(projectIds: readonly string[]): ProjectSnapshot[] {
    if (!projectIds.length) return [];
    const placeholders = projectIds.map(() => '?').join(',');
    return (this.db.prepare(`SELECT value FROM snapshots WHERE project_id IN (${placeholders}) ORDER BY created_at DESC, rowid DESC`).all(...projectIds) as { value: string }[])
      .map(r => JSON.parse(r.value) as ProjectSnapshot);
  }
  deleteProjectSnapshots(projectId: string) {
    this.db.prepare('DELETE FROM snapshots WHERE project_id=?').run(projectId);
  }
  listLlmProfiles(): LlmProfile[] {
    return (this.db.prepare('SELECT value FROM llm_profiles ORDER BY rowid').all() as { value: string }[])
      .map(r => { const { encryptedApiKey: _, ...pub } = JSON.parse(r.value) as StoredLlmProfile; return pub; });
  }
  getLlmProfile(profileId: string): LlmProfile | undefined {
    const row = this.db.prepare('SELECT value FROM llm_profiles WHERE id=?').get(profileId) as { value: string } | undefined;
    if (!row) return undefined;
    const { encryptedApiKey: _, ...pub } = JSON.parse(row.value) as StoredLlmProfile;
    return pub;
  }
  llmApiKey(profileId: string): string {
    const row = this.db.prepare('SELECT value FROM llm_profiles WHERE id=?').get(profileId) as { value: string } | undefined;
    if (!row) throw new Error('AI API 프로필을 찾을 수 없습니다.');
    const stored = JSON.parse(row.value) as StoredLlmProfile;
    return stored.encryptedApiKey ? this.decrypt(stored.encryptedApiKey) : '';
  }
  addLlmProfile(input: { name: string; provider: LlmProviderKind; baseUrl: string; model: string; apiKey: string; maxTurns?: number; serviceTier?: LlmServiceTier; temperature?: number | null; topP?: number | null; maxTokens?: number | null; frequencyPenalty?: number | null; presencePenalty?: number | null; reasoningEffort?: LlmReasoningEffort; geminiSafetyThreshold?: GeminiSafetyThreshold; isDefault?: boolean }): LlmProfile {
    const existing = this.listLlmProfiles();
    const isDefault = input.isDefault === true || existing.length === 0;
    const ts = now();
    const key = input.apiKey.trim();
    const profile: StoredLlmProfile = {
      id: id(),
      name: input.name.trim(),
      provider: input.provider,
      baseUrl: input.baseUrl.trim().replace(/\/+$/, ''),
      model: input.model.trim(),
      keyHint: key ? `••••${key.slice(-4)}` : '(키 없음)',
      maxTurns: Math.min(20, Math.max(1, Math.round(input.maxTurns ?? 8))),
      serviceTier: input.serviceTier ?? 'auto',
      temperature: input.temperature ?? null,
      topP: input.topP ?? null,
      maxTokens: input.maxTokens ?? null,
      frequencyPenalty: input.frequencyPenalty ?? null,
      presencePenalty: input.presencePenalty ?? null,
      reasoningEffort: input.reasoningEffort ?? 'default',
      geminiSafetyThreshold: input.geminiSafetyThreshold ?? 'default',
      isDefault,
      createdAt: ts,
      updatedAt: ts,
      encryptedApiKey: key ? this.encrypt(key) : '',
    };
    this.transaction(() => {
      if (isDefault) {
        for (const row of this.db.prepare('SELECT id, value FROM llm_profiles').all() as { id: string; value: string }[]) {
          const item = JSON.parse(row.value) as StoredLlmProfile;
          if (item.isDefault) this.db.prepare('UPDATE llm_profiles SET value=? WHERE id=?').run(JSON.stringify({ ...item, isDefault: false }), row.id);
        }
      }
      this.db.prepare('INSERT INTO llm_profiles(id,value) VALUES(?,?)').run(profile.id, JSON.stringify(profile));
    });
    const { encryptedApiKey: _, ...pub } = profile;
    return pub;
  }
  updateLlmProfile(profileId: string, patch: { name?: string; provider?: LlmProviderKind; baseUrl?: string; model?: string; apiKey?: string; maxTurns?: number; serviceTier?: LlmServiceTier; temperature?: number | null; topP?: number | null; maxTokens?: number | null; frequencyPenalty?: number | null; presencePenalty?: number | null; reasoningEffort?: LlmReasoningEffort; geminiSafetyThreshold?: GeminiSafetyThreshold; isDefault?: boolean }): LlmProfile {
    const row = this.db.prepare('SELECT value FROM llm_profiles WHERE id=?').get(profileId) as { value: string } | undefined;
    if (!row) throw new Error('AI API 프로필을 찾을 수 없습니다.');
    const cur = JSON.parse(row.value) as StoredLlmProfile;
    const newKey = patch.apiKey !== undefined ? patch.apiKey.trim() : undefined;
    const updated: StoredLlmProfile = {
      ...cur,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
      ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl.trim().replace(/\/+$/, '') } : {}),
      ...(patch.model !== undefined ? { model: patch.model.trim() } : {}),
      ...(patch.maxTurns !== undefined ? { maxTurns: Math.min(20, Math.max(1, Math.round(patch.maxTurns))) } : {}),
      ...(patch.serviceTier !== undefined ? { serviceTier: patch.serviceTier } : {}),
      ...(patch.temperature !== undefined ? { temperature: patch.temperature } : {}),
      ...(patch.topP !== undefined ? { topP: patch.topP } : {}),
      ...(patch.maxTokens !== undefined ? { maxTokens: patch.maxTokens } : {}),
      ...(patch.frequencyPenalty !== undefined ? { frequencyPenalty: patch.frequencyPenalty } : {}),
      ...(patch.presencePenalty !== undefined ? { presencePenalty: patch.presencePenalty } : {}),
      ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
      ...(patch.geminiSafetyThreshold !== undefined ? { geminiSafetyThreshold: patch.geminiSafetyThreshold } : {}),
      ...(patch.isDefault !== undefined ? { isDefault: patch.isDefault } : {}),
      ...(newKey !== undefined ? { keyHint: newKey ? `••••${newKey.slice(-4)}` : '(키 없음)', encryptedApiKey: newKey ? this.encrypt(newKey) : '' } : {}),
      updatedAt: now(),
    };
    this.transaction(() => {
      if (patch.isDefault === true) {
        for (const itemRow of this.db.prepare('SELECT id, value FROM llm_profiles').all() as { id: string; value: string }[]) {
          if (itemRow.id === profileId) continue;
          const item = JSON.parse(itemRow.value) as StoredLlmProfile;
          if (item.isDefault) this.db.prepare('UPDATE llm_profiles SET value=? WHERE id=?').run(JSON.stringify({ ...item, isDefault: false }), itemRow.id);
        }
      }
      this.db.prepare('UPDATE llm_profiles SET value=? WHERE id=?').run(JSON.stringify(updated), profileId);
    });
    const { encryptedApiKey: _, ...pub } = updated;
    return pub;
  }
  deleteLlmProfile(profileId: string) {
    this.db.prepare('DELETE FROM llm_profiles WHERE id=?').run(profileId);
    const remaining = this.listLlmProfiles();
    if (remaining.length > 0 && !remaining.some(p => p.isDefault)) {
      this.updateLlmProfile(remaining[0]!.id, { isDefault: true });
    }
  }
  saveLlmRun(run: LlmRunState) {
    this.db.prepare('INSERT INTO llm_runs(id,started_at,value) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET started_at=excluded.started_at, value=excluded.value')
      .run(run.id, run.startedAt, JSON.stringify(run));
    const oldRows = this.db.prepare('SELECT id FROM llm_runs ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET 30').all() as { id: string }[];
    for (const row of oldRows) this.db.prepare('DELETE FROM llm_runs WHERE id=?').run(row.id);
    return run;
  }
  listLlmRuns(limit = 20): LlmRunState[] {
    return (this.db.prepare('SELECT value FROM llm_runs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(limit) as { value: string }[])
      .map(r => JSON.parse(r.value) as LlmRunState);
  }
  getLlmRun(runId: string): LlmRunState | undefined {
    const row = this.db.prepare('SELECT value FROM llm_runs WHERE id=?').get(runId) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as LlmRunState : undefined;
  }
  deleteLlmRun(runId: string) {
    this.db.prepare('DELETE FROM llm_runs WHERE id=?').run(runId);
  }
  clearLlmRuns(keepIds: readonly string[] = []) {
    if (!keepIds.length) {
      this.db.prepare('DELETE FROM llm_runs').run();
      return;
    }
    const placeholders = keepIds.map(() => '?').join(',');
    this.db.prepare(`DELETE FROM llm_runs WHERE id NOT IN (${placeholders})`).run(...keepIds);
  }
  listRisuPresets(): RisuPromptPresetSummary[] {
    return (this.db.prepare('SELECT value FROM risu_presets ORDER BY rowid DESC').all() as { value: string }[])
      .map(r => {
        const { blocks, ...summary } = JSON.parse(r.value) as RisuPromptPreset;
        return { ...summary, blockCount: blocks.length };
      });
  }
  getRisuPreset(presetId: string): RisuPromptPreset | undefined {
    const row = this.db.prepare('SELECT value FROM risu_presets WHERE id=?').get(presetId) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as RisuPromptPreset : undefined;
  }
  getActiveRisuPreset(allowMcpAgentCall = false): RisuPromptPreset | undefined {
    for (const row of this.db.prepare('SELECT value FROM risu_presets ORDER BY rowid DESC').all() as { value: string }[]) {
      const p = JSON.parse(row.value) as RisuPromptPreset;
      if (p.enabled) {
        if (allowMcpAgentCall && !p.builtin) continue;
        return p;
      }
    }
    return undefined;
  }
  putRisuPreset(preset: RisuPromptPreset): RisuPromptPreset {
    this.db.prepare('INSERT INTO risu_presets(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
      .run(preset.id, JSON.stringify(preset));
    return preset;
  }
  updateRisuPreset(presetId: string, patch: { name?: string; enabled?: boolean; variables?: Record<string, string> }): RisuPromptPresetSummary {
    const existing = this.getRisuPreset(presetId);
    if (!existing) throw new Error('RisuAI 프리셋을 찾을 수 없습니다.');
    const updated: RisuPromptPreset = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.variables !== undefined ? { variables: { ...existing.variables, ...patch.variables } } : {}),
      updatedAt: now(),
    };
    this.transaction(() => {
      if (patch.enabled === true) {
        for (const row of this.db.prepare('SELECT id, value FROM risu_presets').all() as { id: string; value: string }[]) {
          if (row.id === presetId) continue;
          const item = JSON.parse(row.value) as RisuPromptPreset;
          if (item.enabled) this.db.prepare('UPDATE risu_presets SET value=? WHERE id=?').run(JSON.stringify({ ...item, enabled: false }), row.id);
        }
      }
      this.db.prepare('UPDATE risu_presets SET value=? WHERE id=?').run(JSON.stringify(updated), presetId);
    });
    const { blocks, ...summary } = updated;
    return { ...summary, blockCount: blocks.length };
  }
  deleteRisuPreset(presetId: string) {
    const existing = this.getRisuPreset(presetId);
    if (existing?.builtin) throw new Error('기본 내장 프리셋은 삭제할 수 없습니다.');
    this.db.prepare('DELETE FROM risu_presets WHERE id=?').run(presetId);
  }
  close() { this.db.close(); }
}
