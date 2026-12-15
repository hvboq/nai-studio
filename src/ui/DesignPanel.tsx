import { useEffect, useState } from 'react';
import { Check, Copy, FilePenLine } from 'lucide-react';
import type { Asset, Model, Preset, Project } from '../shared/types';
import { api } from './api';
import { Button, CopyButton, Dialog, ErrorNotice, useTask } from './components';

export function useDesignState(project?: Project, model?: Model) {
  const [status, setStatus] = useState<'missing' | 'checking' | 'outdated' | 'ready'>('missing');
  const incompleteEmotions = !!project?.presets.some(preset => preset.enabled && (!preset.prompt.trim() || !preset.interpretation?.trim()));
  const incompleteNaturalLanguage = !!model?.startsWith('v5') && (!project?.characterNaturalLanguage?.trim() || !!project?.presets.some(preset => preset.enabled && !preset.naturalLanguage?.trim()));
  useEffect(() => {
    let cancelled = false;
    if (!project?.design) { setStatus('missing'); return; }
    if (incompleteEmotions || incompleteNaturalLanguage || project.design.promptPolicyVersion !== 1 || !project.design.promptModel || (model && project.design.promptModel !== model)) { setStatus('outdated'); return; }
    setStatus('checking');
    const expected = project.design.sourceSheetHash;
    void crypto.subtle.digest('SHA-256', new TextEncoder().encode(project.sheet)).then(hash => {
      if (cancelled) return;
      const actual = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
      setStatus(actual === expected ? 'ready' : 'outdated');
    }).catch(() => { if (!cancelled) setStatus('outdated'); });
    return () => { cancelled = true; };
  }, [project?.id, project?.sheet, project?.design?.sourceSheetHash, project?.design?.promptPolicyVersion, project?.design?.promptModel, model, incompleteNaturalLanguage, incompleteEmotions]);
  return status;
}

export function isOutdatedAsset(asset: Asset | undefined, project: Project, preset: Preset) {
  if (!asset?.generation) return !!asset?.stale;
  const detached = Boolean(preset.detachCharacterDesign);
  return !!asset.stale || (!detached && !!project.characterTags.trim() && !asset.generation.prompt.includes(project.characterTags))
    || (!!preset.prompt.trim() && !asset.generation.prompt.includes(preset.prompt))
    || (asset.generation.settings.model.startsWith('v5') && [detached ? undefined : project.characterNaturalLanguage, preset.naturalLanguage].some(value => !!value?.trim() && !asset.generation!.prompt.includes(value)));
}

export function DesignRequestButton({ project, variant = 'default' }: { project: Project; variant?: 'default' | 'primary' | 'ghost' }) {
  const task = useTask(); const [copied, setCopied] = useState(false); const [fallback, setFallback] = useState<string | null>(null);
  useEffect(() => { setCopied(false); setFallback(null); }, [project.id]);
  return <div className="design-request-control"><Button variant={variant} busy={task.busy} onClick={() => void task.run(async () => {
    const brief = await api<{ request: string }>(`/api/projects/${project.id}/design-brief`);
    if (!brief.request) throw new Error('디자인 요청을 불러오지 못했어요.');
    try { await navigator.clipboard.writeText(brief.request); setCopied(true); setTimeout(() => setCopied(false), 3500); }
    catch { setFallback(brief.request); }
  })}>{copied ? <Check size={16} /> : <Copy size={16} />}{copied ? '복사됨 · Codex에 붙여넣기' : '디자인 요청 복사'}</Button><ErrorNotice message={task.error} />
    {fallback && <Dialog title="Codex에 디자인 요청하기" subtitle="요청문을 복사해 연결된 Codex 채팅에 붙여 넣으세요." onClose={() => setFallback(null)}><div className="stack"><textarea className="design-request-text" readOnly rows={12} value={fallback} aria-label="디자인 요청문" onFocus={event => event.target.select()} /><CopyButton value={fallback} /></div></Dialog>}
  </div>;
}

export function CharacterDesignPanel({ project, model }: { project: Project; model: Model }) {
  const status = useDesignState(project, model), design = project.design;
  const described = project.presets.filter(preset => preset.enabled && preset.prompt.trim() && preset.interpretation?.trim()).length;
  const enabled = project.presets.filter(preset => preset.enabled).length;
  if (!design) return <div className="stack design-panel"><div className="design-empty"><FilePenLine size={26} /><h2>캐릭터 디자인 미작성</h2><p>시트의 성격과 인상을 해석해 외형·의상·식별 디테일을 정하고, 각 감정에서 드러나는 행동까지 설계해요.</p></div><DesignRequestButton project={project} variant="primary" /><p className="field-hint">복사한 요청을 MCP로 연결된 Codex 채팅에 붙여 넣으세요. 짧은 시트도 구체적인 디자인으로 확장하도록 요청해요. 이 버튼 자체가 AI 분석이나 생성을 시작하지는 않아요.</p>{!!project.characterTags && <p className="design-notice">외형 태그는 있지만, 시트 해석과 캐릭터 디자인 기록은 아직 없어요. 기존 이미지와 수동 태그는 유지돼요.</p>}</div>;
  const identityLabels = { body: '체형과 실루엣', face: '얼굴', hair: '머리', eyes: '눈매·눈동자·눈 크기', skin: '피부와 특징', outfit: '의상', accessories: '소품과 장신구' } as const;
  return <div className="stack design-panel"><div><span className={`design-state ${status === 'outdated' ? 'needs-design' : ''}`}>{status === 'outdated' ? '모델별 프롬프트 갱신 필요' : status === 'checking' ? '시트와 감정 설계 확인 중' : '디자인 기록 있음'}</span><h2>캐릭터 디자인</h2><p className="design-concept">{design.concept}</p></div>{status === 'outdated' && <p className="design-notice">현재 모델과 설계 모델이 다르거나, 이전 작성 방식의 설계 또는 미완성 프롬프트예요. 요청문을 복사해 현재 시트와 감정 목록에 맞춰 디자인을 갱신하세요.</p>}
    <DesignRequestButton project={project} /><p className="field-hint">Codex는 아래 디자인과 감정 프롬프트를 함께 작성해요. 그림체·품질·구도는 사용자의 설정을 유지해요.</p>
    <section className="design-section"><h3>시트에서 확인한 정보</h3><ul>{design.sourceFacts.map((fact, index) => <li key={index}>{fact}</li>)}</ul></section>
    <section className="design-section"><h3>구체화한 디테일</h3>{design.inferences.length ? <dl>{design.inferences.map((item, index) => <div key={index}><dt>{item.decision}</dt><dd>{item.reason}</dd></div>)}</dl> : <p className="field-hint">추론으로 추가한 디테일이 없어요.</p>}</section>
    <section className="design-section"><h3>모든 감정에 유지할 외형</h3><p className="field-hint">눈은 가장 중요한 식별 특징이에요. 눈매·크기·눈동자의 고정된 디자인을 유지하고, 시선과 눈을 뜨는 정도는 감정에 맞게 달라져요.</p><div className="design-identity">{(Object.keys(identityLabels) as Array<keyof typeof identityLabels>).map(key => <details key={key} open><summary>{identityLabels[key]}</summary><p>{design.identity[key].description}</p>{design.identity[key].tags && <pre>{design.identity[key].tags}</pre>}</details>)}</div></section>
    {project.characterNaturalLanguage && <section className="design-section"><h3>공통 외형 자연어 · V5</h3><p>{project.characterNaturalLanguage}</p></section>}
    <section className="design-section"><h3>성격과 표현 방식</h3><dl><div><dt>기본 성향</dt><dd>{design.personality.disposition}</dd></div><div><dt>사람을 대하는 방식</dt><dd>{design.personality.socialBehavior}</dd></div><div><dt>속마음과 겉모습의 간극</dt><dd>{design.personality.emotionalTension}</dd></div></dl><ul>{design.personality.expressionHabits.map((habit, index) => <li key={index}>{habit}</li>)}</ul></section>
    <section className="design-section"><h3>감정별 표현 설계 · {described}/{enabled}</h3><p className="field-hint">같은 감정 이름을 쓰더라도, 이 캐릭터가 표현하는 방식은 각각 설계해요.</p><dl>{project.presets.filter(preset => preset.enabled).map(preset => <div key={preset.id}><dt>{preset.label} <span className="mono">{preset.key}</span></dt><dd>{preset.interpretation || '캐릭터에 맞춘 표현 해석이 아직 없어요.'}</dd></div>)}</dl></section>
  </div>;
}
