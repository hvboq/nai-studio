import { useEffect, useRef, useState } from 'react';
import { Download, ImagePlus, Images, LockKeyhole, Paintbrush, Play, RotateCcw, Save, Trash2, Upload, X } from 'lucide-react';
import type { Asset, Model, Preset, Project, Reference, Settings, StudioState } from '../shared/types';
import { api, bytes, dateTime } from './api';
import type { RequestGenerateFn } from './App';
import type { RollbackTab } from './RollbackDialog';
import { Button, EmptyState, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';
import { CharacterDesignPanel, DesignRequestButton } from './DesignPanel';

export function Inspector({ designFocus, project, preset, state, refresh, onRequestGenerate, onOpenReferences, onOpenRollback, onEdit, onPresetDeleted, onClose }: { designFocus?: number; project: Project; preset?: Preset; state: StudioState; refresh: () => Promise<void>; onRequestGenerate: RequestGenerateFn; onOpenReferences: () => void; onOpenRollback: (tab: RollbackTab) => void; onEdit: (asset: Asset) => void; onPresetDeleted: () => void; onClose: () => void }) {
  const [tab, setTab] = useState<'preset' | 'character' | 'design'>('preset');
  useEffect(() => { if (preset) setTab('preset'); }, [preset?.id]);
  useEffect(() => { setTab(designFocus ? 'design' : 'preset'); }, [designFocus]);
  const projectStyle = project.stylePresetId ? state.styles.find(s => s.id === project.stylePresetId) ?? null : null;
  const effectiveSettings: Settings = projectStyle
    ? { ...state.settings, ...(projectStyle.generation ?? {}), stylePrompt: projectStyle.stylePrompt, qualityPrompt: projectStyle.qualityPrompt, suffixPrompt: projectStyle.suffixPrompt, negativePrompt: projectStyle.negativePrompt }
    : state.settings;
  const effectiveModel: Model = effectiveSettings.model;
  return <aside className="inspector"><div className="inspector-tabs" role="tablist" aria-label="편집 대상"><button role="tab" aria-selected={tab === 'preset'} className={tab === 'preset' ? 'active' : ''} onClick={() => setTab('preset')}>감정 프리셋</button><button role="tab" aria-selected={tab === 'design'} className={tab === 'design' ? 'active' : ''} onClick={() => setTab('design')}>캐릭터 디자인</button><button role="tab" aria-selected={tab === 'character'} className={tab === 'character' ? 'active' : ''} onClick={() => setTab('character')}>캐릭터 시트</button><IconButton className="inspector-close-btn" label="편집 패널 닫기" onClick={onClose}><X size={16} /></IconButton></div><div className="inspector-body">{tab === 'preset' ? preset ? <PresetForm key={preset.id} project={project} preset={preset} state={state} effectiveSettings={effectiveSettings} refresh={refresh} onRequestGenerate={onRequestGenerate} onOpenRollback={onOpenRollback} onEdit={onEdit} onDeleted={onPresetDeleted} /> : <EmptyState icon={<ImagePlus size={25} />} title="프리셋을 선택하세요">에셋 타일을 누르면 감정 태그와 이미지를 편집할 수 있어요.</EmptyState> : tab === 'design' ? <CharacterDesignPanel key={project.id} project={project} model={effectiveModel} /> : <CharacterForm key={project.id} project={project} state={state} effectiveModel={effectiveModel} refresh={refresh} onOpenReferences={onOpenReferences} onOpenRollback={onOpenRollback} />}</div></aside>;
}

const QUICK_FRAMINGS = ['upper body', 'cowboy shot', 'full body', 'portrait', 'close-up', 'from above', 'pov'] as const;

function PresetForm({ project, preset, state, effectiveSettings, refresh, onRequestGenerate, onOpenRollback, onEdit, onDeleted }: { project: Project; preset: Preset; state: StudioState; effectiveSettings: Settings; refresh: () => Promise<void>; onRequestGenerate: RequestGenerateFn; onOpenRollback: (tab: RollbackTab) => void; onEdit: (asset: Asset) => void; onDeleted: () => void }) {
  const effectiveModel = effectiveSettings.model;
  const pick = () => ({ label: preset.label, key: preset.key, prompt: preset.prompt, framing: preset.framing || '', background: preset.background || '', width: preset.width ?? null, height: preset.height ?? null, seed: preset.seed ?? null, naturalLanguage: preset.naturalLanguage || '', interpretation: preset.interpretation || '', negativePrompt: preset.negativePrompt, enabled: preset.enabled, detachCharacterDesign: Boolean(preset.detachCharacterDesign) });
  const [draft, setDraft] = useState(pick); const [dirty, setDirty] = useState(false); const task = useTask(refresh); const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!dirty) setDraft(pick()); }, [preset.revision]);
  const asset = state.assets.find(item => item.id === preset.resultAssetId);
  const oldAssets = state.assets.filter(item => item.projectId === project.id && (item.presetId === preset.id || !item.presetId) && item.id !== asset?.id && item.kind !== 'reference');
  const activeJob = state.jobs.find(job => job.projectId === project.id && job.presetId === preset.id && ['queued', 'running', 'waiting'].includes(job.status));
  const change = <K extends keyof typeof draft>(key: K, value: typeof draft[K]) => { setDraft(current => ({ ...current, [key]: value })); setDirty(true); };
  async function save() { await api(`/api/projects/${project.id}/presets/${preset.id}`, 'PATCH', draft); setDirty(false); }
  return <div className="stack"><div className="inspector-title"><h2>{preset.label}</h2><span className="mono">{preset.key}</span></div>
    {asset && <div className="selected-asset"><a href={asset.url} target="_blank" rel="noreferrer" title="원본 이미지 열기"><img src={asset.url} alt={`${project.name} ${preset.label}`} width={asset.width} height={asset.height} /></a><div className="asset-meta"><span>{asset.width} × {asset.height}</span><span>{bytes(asset.size)}</span><span>{asset.kind === 'edited' ? '편집본' : asset.kind === 'imported' ? '가져온 이미지' : '생성 이미지'}</span></div><div className="button-row"><Button onClick={() => onEdit(asset)}><Paintbrush size={15} />이미지 편집</Button><a className="icon-button" href={asset.url} download={asset.filename} aria-label="원본 다운로드" title="원본 다운로드"><Download size={17} /></a><IconButton label="현재 이미지 삭제" onClick={() => void task.run(() => api(`/api/assets/${asset.id}`, 'DELETE'))}><Trash2 size={16} /></IconButton></div></div>}
    <div className="form-grid compact"><Field label="이름"><input value={draft.label} onChange={event => change('label', event.target.value)} /></Field><Field label="파일명 키"><input value={draft.key} onChange={event => change('key', event.target.value)} spellCheck={false} /></Field></div>
    <Field label="개별 구도 (Framing)" hint="기본 3가지 외에도 원하는 구도·앵글 태그를 자유롭게 적을 수 있어요.">
      <input value={draft.framing} onChange={event => change('framing', event.target.value)} placeholder="예: cowboy shot, from above, close-up" spellCheck={false} />
      <div className="quick-chip-row">{QUICK_FRAMINGS.map(item => <button type="button" key={item} className={`quick-chip ${draft.framing.trim() === item ? 'active' : ''}`} onClick={() => change('framing', item)}>{item}</button>)}</div>
    </Field>
    <Field label="개별 배경 태그 (AI 지정용)" hint={effectiveSettings.background === 'ai' ? '배경이 ‘AI 지정’으로 설정되어 있어요. 이 칸의 태그가 프롬프트에 그대로 추가돼요.' : '설정 → 생성 설정에서 배경을 ‘AI 지정’으로 선택하면 이 칸의 배경 태그가 적용돼요.'}>
      <input value={draft.background} onChange={event => change('background', event.target.value)} placeholder="예: pastel pink background, warm sunlight, gradient background" spellCheck={false} />
    </Field>
    <div className="field">
      <span className="field-label">개별 이미지 크기 {effectiveSettings.allowAnlas ? '(고해상도 허용됨)' : '(무료 범위 기준)'}</span>
      <div className="quick-chip-row">
        <button type="button" className={`quick-chip ${draft.width === null && draft.height === null ? 'active' : ''}`} onClick={() => { setDraft(c => ({ ...c, width: null, height: null })); setDirty(true); }}>추천 기본 ({effectiveSettings.width}×{effectiveSettings.height})</button>
        <button type="button" className={`quick-chip ${draft.width === 832 && draft.height === 1216 ? 'active' : ''}`} onClick={() => { setDraft(c => ({ ...c, width: 832, height: 1216 })); setDirty(true); }}>세로 832×1216</button>
        <button type="button" className={`quick-chip ${draft.width === 1216 && draft.height === 832 ? 'active' : ''}`} onClick={() => { setDraft(c => ({ ...c, width: 1216, height: 832 })); setDirty(true); }}>가로 1216×832</button>
        <button type="button" className={`quick-chip ${draft.width === 1024 && draft.height === 1024 ? 'active' : ''}`} onClick={() => { setDraft(c => ({ ...c, width: 1024, height: 1024 })); setDirty(true); }}>정사각 1024×1024</button>
        {effectiveSettings.allowAnlas && <>
          <button type="button" className={`quick-chip ${draft.width === 1024 && draft.height === 1536 ? 'active' : ''}`} onClick={() => { setDraft(c => ({ ...c, width: 1024, height: 1536 })); setDirty(true); }}>고해상도 1024×1536</button>
          <button type="button" className={`quick-chip ${draft.width === 1536 && draft.height === 1024 ? 'active' : ''}`} onClick={() => { setDraft(c => ({ ...c, width: 1536, height: 1024 })); setDirty(true); }}>고해상도 1536×1024</button>
        </>}
      </div>
      <div className="form-grid compact">
        <Field label="가로"><input type="number" min={64} max={4096} step={64} placeholder={String(effectiveSettings.width)} value={draft.width ?? ''} onChange={e => change('width', e.target.value === '' ? null : Number(e.target.value))} /></Field>
        <Field label="세로"><input type="number" min={64} max={4096} step={64} placeholder={String(effectiveSettings.height)} value={draft.height ?? ''} onChange={e => change('height', e.target.value === '' ? null : Number(e.target.value))} /></Field>
      </div>
    </div>
    <Field label="고정 Seed (유저 전용)" hint="AI는 멋대로 건드리지 않아요. 비워 두면 매번 새로 뽑아요.">
      <div className="seed-control-row">
        <input type="number" min={0} max={4294967295} placeholder="무작위" value={draft.seed ?? ''} onChange={e => change('seed', e.target.value === '' ? null : Number(e.target.value))} />
        {asset?.generation && <Button variant="ghost" onClick={() => change('seed', asset.generation!.seed)}>현재 Seed</Button>}
        {draft.seed !== null && <Button variant="ghost" onClick={() => change('seed', null)}>해제</Button>}
      </div>
    </Field>
    <Toggle label="공통 캐릭터 디자인에서 분리 (독립 프롬프트)" hint="켜면 캐릭터의 공통 외형 태그·자연어·캐릭터 네거티브를 빼고, 스튜디오 화풍 + 이 프리셋 프롬프트만으로 생성해요." checked={draft.detachCharacterDesign} onChange={value => change('detachCharacterDesign', value)} />
    <Field label="이 캐릭터의 감정 표현" hint="설계 설명이에요. 생성 프롬프트에는 들어가지 않아요."><textarea rows={3} value={draft.interpretation} onChange={event => change('interpretation', event.target.value)} placeholder="이 감정을 드러내거나 숨기는 방식과 얼굴·시선·몸짓을 구체적으로 적어 주세요." /></Field><Field label="감정·행동 태그"><textarea rows={5} value={draft.prompt} onChange={event => change('prompt', event.target.value)} placeholder="이 캐릭터에 맞춰 작성한 표정, 자세, 행동 태그" spellCheck={false} /></Field><Field label="감정·행동 자연어 · V5" hint={effectiveModel.startsWith('v5') ? '태그로 부족한 표정·시선·손짓의 관계를 짧은 영어 문장으로 보완해요.' : 'V4.5에서는 이 자연어를 생성에 넣지 않아요.'}><textarea rows={3} value={draft.naturalLanguage} onChange={event => change('naturalLanguage', event.target.value)} spellCheck={false} /></Field><Field label="추가 네거티브 태그"><textarea rows={3} value={draft.negativePrompt} onChange={event => change('negativePrompt', event.target.value)} spellCheck={false} /></Field><Toggle label="일괄 생성에 포함" checked={draft.enabled} onChange={enabled => change('enabled', enabled)} /><div className="protected-note"><LockKeyhole size={13} /><span>공통 화풍과 퀄리티는 설정(또는 캐릭터별 화풍 지정)에서 관리해요.</span></div><ErrorNotice message={task.error} />
    {(!draft.prompt.trim() || (!draft.detachCharacterDesign && !project.characterTags.trim())) && <p className="design-notice">외형과 이 감정의 프롬프트를 먼저 작성하세요. (또는 위 ‘공통 캐릭터 디자인에서 분리’를 켜고 단독 프롬프트로 생성할 수 있어요.)</p>}<div className="button-row"><Button busy={task.busy} disabled={!dirty} onClick={() => void task.run(save)}><Save size={15} />프리셋 저장</Button><Button variant="primary" busy={task.busy} disabled={!!activeJob || !draft.prompt.trim() || (!draft.detachCharacterDesign && !project.characterTags.trim())} onClick={() => void task.run(async () => { if (dirty) await save(); await onRequestGenerate({ projectIds: [project.id], presetIds: [preset.id], force: true }); })}><Play size={15} />{activeJob ? '대기열에 있음' : asset ? '다시 생성' : '생성'}</Button></div>
    <input className="visually-hidden" ref={input} type="file" accept="image/png,image/jpeg,image/webp" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void task.run(async () => { const form = new FormData(); form.append('file', file); form.append('kind', 'imported'); form.append('presetId', preset.id); await api(`/api/projects/${project.id}/assets`, 'POST', form); }); }} /><div className="button-row"><Button onClick={() => input.current?.click()} busy={task.busy}><Upload size={15} />이미지 직접 가져오기</Button><Button variant="ghost" onClick={() => onOpenRollback('preset')}><RotateCcw size={15} />이 프리셋 롤백</Button></div>
    {preset.suppressed && <p className="field-hint">삭제한 이미지는 자동 생성에서 제외돼요. ‘생성’을 누르면 다시 만들 수 있어요.</p>}
    {asset?.generation && <details className="metadata-details"><summary>생성에 사용한 설정</summary><dl><dt>생성 시각</dt><dd>{dateTime(asset.createdAt)}</dd><dt>Seed</dt><dd>{asset.generation.seed}</dd><dt>모델</dt><dd>{asset.generation.settings.model}</dd></dl><pre>{asset.generation.prompt}</pre><p className="field-label">네거티브</p><pre>{asset.generation.negativePrompt}</pre></details>}
    {oldAssets.length > 0 && <details className="metadata-details"><summary>이전·가져온 이미지 {oldAssets.length}개</summary><div className="history-images">{oldAssets.map(old => <div key={old.id}><button onClick={() => onEdit(old)} title="이 이미지 편집"><img loading="lazy" src={old.url} alt={`${preset.label} 이전 이미지`} width={old.width} height={old.height} /></button><Button busy={task.busy} onClick={() => void task.run(async () => { if (old.presetId) await api(`/api/assets/${old.id}/select`, 'POST'); else { const response = await fetch(old.url); if (!response.ok) throw new Error('원본 이미지를 읽지 못했어요.'); const blob = await response.blob(); const form = new FormData(); form.append('file', blob, old.filename); form.append('kind', 'imported'); form.append('presetId', preset.id); await api(`/api/projects/${project.id}/assets`, 'POST', form); } })}>결과로 사용</Button><div className="button-row"><a href={old.url} download={old.filename}>원본 저장</a><IconButton label="이전 이미지 삭제" onClick={() => void task.run(() => api(`/api/assets/${old.id}`, 'DELETE'))}><Trash2 size={14} /></IconButton></div></div>)}</div></details>}
    <div className="danger-zone"><Button variant="danger" busy={task.busy} onClick={() => void task.run(async () => { await api(`/api/projects/${project.id}/presets/${preset.id}`, 'DELETE'); onDeleted(); })}><Trash2 size={15} />프리셋 삭제</Button></div>
  </div>;
}

function CharacterForm({ project, state, effectiveModel, refresh, onOpenReferences, onOpenRollback }: { project: Project; state: StudioState; effectiveModel: Model; refresh: () => Promise<void>; onOpenReferences: () => void; onOpenRollback: (tab: RollbackTab) => void }) {
  const pick = () => ({ name: project.name, exportName: project.exportName, sheet: project.sheet, characterTags: project.characterTags, characterNaturalLanguage: project.characterNaturalLanguage || '', negativeTags: project.negativeTags });
  const [draft, setDraft] = useState(pick); const [dirty, setDirty] = useState(false); const input = useRef<HTMLInputElement>(null); const task = useTask(refresh);
  useEffect(() => { if (!dirty) setDraft(pick()); }, [project.revision]);
  const change = <K extends keyof typeof draft>(key: K, value: typeof draft[K]) => { setDraft(current => ({ ...current, [key]: value })); setDirty(true); };
  const validStyleId = project.stylePresetId && state.styles.some(s => s.id === project.stylePresetId) ? project.stylePresetId : '';
  return <div className="stack">
    <Field label="캐릭터 전용 화풍 프리셋" hint={state.styles.length ? '선택 즉시 이 캐릭터에 반영돼요. 미지정이면 스튜디오 기본 화풍을 써요.' : '설정 → 화풍·퀄리티에서 화풍 프리셋을 먼저 보관하면 캐릭터별로 고를 수 있어요.'}>
      <select value={validStyleId} disabled={task.busy} onChange={event => void task.run(() => api(`/api/projects/${project.id}`, 'PATCH', { stylePresetId: event.target.value || null }))}>
        <option value="">스튜디오 기본 화풍 사용</option>
        {state.styles.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
    </Field>
    <div className="button-row"><Button variant="ghost" onClick={() => onOpenRollback('character')}><RotateCcw size={15} />캐릭터 롤백 · 백업</Button></div>
    <Field label="캐릭터 이름"><input value={draft.name} onChange={event => change('name', event.target.value)} /></Field><Field label="내보내기 이름"><input value={draft.exportName} onChange={event => change('exportName', event.target.value)} /></Field><DesignRequestButton project={project} /><p className="field-hint">시트를 수정했다면 먼저 저장하고 디자인 요청을 복사하세요.</p><Field label="캐릭터 시트"><textarea rows={11} value={draft.sheet} onChange={event => change('sheet', event.target.value)} placeholder="외형, 성격, 배경 설명" /></Field><Field label="공통 외형 태그"><textarea rows={5} value={draft.characterTags} onChange={event => change('characterTags', event.target.value)} placeholder="머리색, 눈, 의상 등 캐릭터 태그" spellCheck={false} /></Field><Field label="공통 외형 자연어 · V5" hint={effectiveModel.startsWith('v5') ? '의상 구조나 얼굴의 비율처럼 태그만으로 부족한 관계를 영어 문장으로 작성해요.' : 'V4.5에서는 이 자연어를 생성에 넣지 않아요.'}><textarea rows={4} value={draft.characterNaturalLanguage} onChange={event => change('characterNaturalLanguage', event.target.value)} spellCheck={false} /></Field><Field label="캐릭터 네거티브 태그"><textarea rows={3} value={draft.negativeTags} onChange={event => change('negativeTags', event.target.value)} spellCheck={false} /></Field><ErrorNotice message={task.error} /><Button busy={task.busy} variant="primary" disabled={!dirty} onClick={() => void task.run(async () => { await api(`/api/projects/${project.id}`, 'PATCH', draft); setDirty(false); })}><Save size={15} />캐릭터 저장</Button>
    <section className="form-section"><div className="section-heading"><h3>참고 이미지 ({project.references.filter(r => r.enabled).length}장 활성)</h3><Button variant="ghost" onClick={onOpenReferences}><Images size={15} />레퍼런스 창 열기</Button></div><p className="field-hint">상단 ‘레퍼런스’ 버튼 또는 에셋 우클릭으로도 바로 추가·관리할 수 있어요(참고 1장당 5 Anlas).</p><input className="visually-hidden" ref={input} type="file" accept="image/png,image/jpeg,image/webp" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void task.run(async () => { const form = new FormData(); form.append('file', file); form.append('kind', 'reference'); const asset = await api<Asset>(`/api/projects/${project.id}/assets`, 'POST', form); await api(`/api/projects/${project.id}`, 'PATCH', { references: [...project.references, { assetId: asset.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }] }); }); }} />
      {project.references.length === 0 ? <button className="reference-empty" onClick={() => input.current?.click()}><ImagePlus size={22} /><span>참고 그림 추가</span></button> : project.references.map(reference => <ReferenceEditor key={reference.assetId} reference={reference} project={project} model={effectiveModel} asset={state.assets.find(asset => asset.id === reference.assetId)} refresh={refresh} />)}
    </section>{project.importWarnings && project.importWarnings.length > 0 && <details className="metadata-details"><summary>가져오기 알림</summary><ul>{project.importWarnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul></details>}
  </div>;
}

function PlusIcon() { return <ImagePlus size={18} />; }

function ReferenceEditor({ reference, project, model, asset, refresh }: { reference: Reference; project: Project; model: Model; asset?: Asset; refresh: () => Promise<void> }) {
  const [draft, setDraft] = useState(reference); const task = useTask(refresh);
  const isV5 = model.startsWith('v5');
  useEffect(() => { setDraft(reference); }, [reference]);
  const setMode = (mode: Reference['mode']) => setDraft(current => ({
    ...current,
    mode,
    preferSameOutfit: mode === 'character&style' ? (current.mode === 'character&style' ? current.preferSameOutfit ?? true : true) : mode === 'character' ? (current.mode === 'character' ? current.preferSameOutfit ?? false : false) : undefined,
  }));
  return <div className="reference-row">{asset && <img src={asset.url} alt="캐릭터 참고 이미지" width={asset.width} height={asset.height} />}<div className="reference-controls"><Toggle label="참조 사용" checked={draft.enabled} onChange={enabled => setDraft(current => ({ ...current, enabled }))} /><Field label="참조 유형"><select value={draft.mode} onChange={event => setMode(event.target.value as Reference['mode'])}><option value="character">캐릭터</option><option value="style">화풍</option><option value="character&style">캐릭터 + 화풍</option><option value="outfit" disabled={!isV5 && draft.mode !== 'outfit'}>의상 (Outfit · V5 전용)</option></select></Field>{isV5 ? <>
    <Field label="강도 (0 ~ 5 · 기본 1)" hint="화풍이나 의상이 약하면 1보다 높여 보세요."><input type="number" min={0} max={5} step={0.1} value={draft.strength} onChange={event => setDraft(current => ({ ...current, strength: Number(event.target.value) }))} /></Field>
    {(draft.mode === 'character' || draft.mode === 'character&style') && <Toggle label="같은 의상 유지 (Prefer same outfit)" hint={draft.mode === 'character&style' ? '기본 켜짐 · 끄면 화풍·얼굴만 유지하고 의상은 자유롭게 바꿔요.' : '기본 꺼짐 · 켜면 참고 그림의 의상까지 함께 유지해요.'} checked={draft.preferSameOutfit ?? (draft.mode === 'character&style')} onChange={preferSameOutfit => setDraft(current => ({ ...current, preferSameOutfit }))} />}
  </> : <>
    <div className="form-grid compact"><Field label="강도 (0 ~ 1)"><input type="number" min={0} max={1} step={0.05} value={draft.strength} onChange={event => setDraft(current => ({ ...current, strength: Number(event.target.value) }))} /></Field><Field label="충실도 (0 ~ 1)"><input type="number" min={0} max={1} step={0.05} value={draft.fidelity} onChange={event => setDraft(current => ({ ...current, fidelity: Number(event.target.value) }))} /></Field></div>
    {(draft.mode === 'outfit' || draft.strength > 1) && <p className="design-notice">현재 V4.5 모델이 선택되어 있어요. 의상 레퍼런스와 1 초과 강도는 V5에서만 사용할 수 있어요.</p>}
  </>}<div className="button-row"><Button busy={task.busy} onClick={() => void task.run(() => api(`/api/projects/${project.id}`, 'PATCH', { references: project.references.map(item => item.assetId === draft.assetId ? draft : item) }))}>참조 저장</Button><IconButton label="참고 이미지 연결 해제" onClick={() => void task.run(() => api(`/api/projects/${project.id}`, 'PATCH', { references: project.references.filter(item => item.assetId !== draft.assetId) }))}><X size={16} /></IconButton></div><ErrorNotice message={task.error} /></div></div>;
}
