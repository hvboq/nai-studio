import { useEffect, useRef, useState } from 'react';
import { BookOpen, Bot, Cable, Check, Copy, KeyRound, LockKeyhole, Palette, Plus, RefreshCw, ShieldCheck, SlidersHorizontal, Sparkles, Trash2 } from 'lucide-react';
import type { Account, Settings, StudioState, UpdateCheckResult } from '../shared/types';
import { api } from './api';
import { Button, CopyButton, Dialog, EmptyState, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';
import { LlmSettingsPanel } from './LlmSettingsPanel';
import { ModulesPanel } from './ModulesPanel';
import { isSkipReferenceAnlasConfirm, setSkipReferenceAnlasConfirm } from './ReferenceDialog';
import { ThemePickerPanel, type ThemeId } from './ThemePicker';

type Tab = 'prompts' | 'generation' | 'theme' | 'modules' | 'llm' | 'accounts' | 'integration';
const models = [['v4.5-full', 'V4.5 Full'], ['v4.5-curated', 'V4.5 Curated'], ['v5-full', 'V5 Full'], ['v5-curated', 'V5 Curated']];

export function SettingsDialog({ state, theme, onSelectTheme, onClose, refresh, initialTab = 'prompts' }: { state: StudioState; theme: ThemeId; onSelectTheme: (theme: ThemeId) => void; onClose: () => void; refresh: () => Promise<void>; initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [draft, setDraft] = useState<Settings>(() => ({ ...state.settings }));
  const [saved, setSaved] = useState(false);
  const [styleName, setStyleName] = useState('');
  const [askRefAnlas, setAskRefAnlas] = useState(() => !isSkipReferenceAnlasConfirm());
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const task = useTask(refresh);
  const change = <K extends keyof Settings>(key: K, value: Settings[K]) => { setSaved(false); setDraft(current => ({ ...current, [key]: value })); };
  const number = (key: keyof Settings, label: string, min: number, max?: number, step = 1, hint?: string) => <Field label={label} hint={hint}><input type="number" min={min} max={max} step={step} value={draft[key] as number} onChange={event => change(key, Number(event.target.value) as never)} /></Field>;
  return <Dialog className="settings-dialog" title="스튜디오 설정" onClose={onClose} footer={tab === 'prompts' || tab === 'generation' ? <><span className="save-indicator">{saved && <><Check size={15} /> 저장됨</>}</span><Button onClick={onClose}>닫기</Button><Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => { await api('/api/settings', 'POST', draft); setSaved(true); })}>설정 저장</Button></> : tab === 'theme' ? <Button variant="primary" onClick={onClose}>닫기</Button> : undefined}>
    <div className="settings-tabs" role="tablist" aria-label="설정 분류">{([
      ['prompts', '화풍·퀄리티', LockKeyhole], ['generation', '생성 설정', SlidersHorizontal], ['theme', '테마', Palette], ['modules', '모듈·가이드북', BookOpen], ['llm', '내장 AI API', Bot], ['accounts', 'NAI 계정', KeyRound], ['integration', 'AI 연동', Cable],
    ] as const).map(([key, label, Icon]) => <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}><Icon size={16} />{label}</button>)}</div>
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />
    {tab === 'prompts' && <div className="settings-content">
      <div className={`ai-style-permission-box ${draft.allowAiStyleEdit ? 'unlocked' : ''}`}>
        <div className="inline-note">
          {draft.allowAiStyleEdit ? <Sparkles size={20} /> : <ShieldCheck size={20} />}
          <p>{draft.allowAiStyleEdit ? 'AI가 공통 화풍·퀄리티 프롬프트를 수정할 수 있도록 열려 있어요. AI 채팅창에서 원하는 그림체·작가 조합을 부탁하고 보관함에 저장해 달라고 해 보세요!' : '기본 보호 상태예요. 연결된 AI가 내 공통 화풍과 퀄리티를 임의로 바꾸지 못하도록 잠가 둡니다.'}</p>
        </div>
        <Toggle
          label="AI가 공통 화풍·퀄리티 수정 가능하게 허용"
          hint="체크하고 ‘설정 저장’을 누르면 AI(MCP)가 아래 화풍·퀄리티 칸을 직접 작성·수정하고 프리셋 보관함에 저장할 수 있어요."
          checked={draft.allowAiStyleEdit}
          onChange={value => change('allowAiStyleEdit', value)}
        />
      </div>
      <Field label="화풍 프롬프트" hint="작가 태그, 그림체, 색감 등을 원문 그대로 사용해요."><textarea rows={4} value={draft.stylePrompt} onChange={event => change('stylePrompt', event.target.value)} placeholder="사용할 화풍 태그" spellCheck={false} /></Field>
      <Field label="퀄리티 프롬프트"><textarea rows={3} value={draft.qualityPrompt} onChange={event => change('qualityPrompt', event.target.value)} placeholder="사용할 퀄리티 태그" spellCheck={false} /></Field>
      <Field label="마지막에 붙일 공통 프롬프트"><textarea rows={3} value={draft.suffixPrompt} onChange={event => change('suffixPrompt', event.target.value)} spellCheck={false} /></Field>
      <Field label="공통 네거티브 프롬프트"><textarea rows={3} value={draft.negativePrompt} onChange={event => change('negativePrompt', event.target.value)} spellCheck={false} /></Field>
      <Toggle label="기본 품질 태그 추가" hint="켜면 best quality, amazing quality, very aesthetic을 명시적으로 추가해요." checked={draft.addQualityTags} onChange={value => change('addQualityTags', value)} />
      <section className="form-section"><h3>화풍·생성 통합 프리셋 보관함</h3><div className="style-save-row"><Field label="현재 화풍 + 생성 설정을 함께 저장할 이름"><input value={styleName} onChange={event => setStyleName(event.target.value)} placeholder="프리셋 이름 (화풍·모델·해상도·스텝 등 함께 저장)" /></Field><Button disabled={!styleName.trim()} busy={task.busy} onClick={() => void task.run(async () => { const { stylePrompt, qualityPrompt, suffixPrompt, negativePrompt, model, framing, background, backgroundPrompt, width, height, steps, guidance, cfgRescale, sampler, seed, addQualityTags, allowAnlas } = draft; const generation = { model, framing, background, backgroundPrompt, width, height, steps, guidance, cfgRescale, sampler, seed, addQualityTags, allowAnlas }; await api('/api/settings', 'POST', draft); await api('/api/styles', 'POST', { name: styleName.trim(), stylePrompt, qualityPrompt, suffixPrompt, negativePrompt, generation }); setStyleName(''); setSaved(true); })}><Plus size={15} />보관</Button></div>{state.styles.map(style => { const gen = style.generation; const summary = gen?.model ? `${gen.model.replace('v', 'V').replace('-', ' ')}${gen.width && gen.height ? ` · ${gen.width}×${gen.height}` : ''}${gen.steps ? ` · Steps ${gen.steps}` : ''}${gen.guidance != null ? ` · CFG ${gen.guidance}` : ''}${gen.cfgRescale ? ` · Rescale ${gen.cfgRescale}` : ''}` : (style.source || '화풍 전용 프리셋'); return <div className="compact-row" key={style.id}><span><strong>{style.name}</strong><small>{summary}</small></span><Button busy={task.busy} onClick={() => void task.run(async () => { const applied = await api<Settings>(`/api/styles/${style.id}/apply`, 'POST', {}); setDraft(applied); setSaved(true); })}>적용·저장</Button><IconButton label={`${style.name} 화풍 프리셋 삭제`} onClick={() => void task.run(() => api(`/api/styles/${style.id}`, 'DELETE'))}><Trash2 size={15} /></IconButton></div>; })}<p className="field-hint">‘보관’하면 현재 화풍 프롬프트와 생성 설정(모델·배경·추천 해상도·Steps·CFG·스케일링·Sampler 등)이 한 세트로 묶여 저장되고, ‘적용·저장’을 누르면 둘 다 즉시 반영돼요.</p></section>
    </div>}
    {tab === 'generation' && <div className="settings-content">
      <div className="form-grid"><Field label="생성 모델"><select value={draft.model} onChange={event => change('model', event.target.value as Settings['model'])}>{models.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field><Field label="배경" hint={!draft.model.startsWith('v5') && draft.background === 'transparent' ? 'V4.5에서는 투명 이외의 배경을 선택해 주세요.' : draft.background === 'ai' ? 'AI가 각 감정 프리셋의 분위기에 맞는 배경 색상·배경 태그를 개별적으로 프롬프트에 추가해요.' : draft.background === 'custom' ? '아래에 입력한 배경 태그를 모든 프리셋에 공통으로 붙여요.' : undefined}><select value={draft.background} onChange={event => change('background', event.target.value as Settings['background'])}><option value="white">하양 (흰 배경)</option><option value="transparent" disabled={!draft.model.startsWith('v5')}>투명 배경 · V5</option><option value="custom">사용자 지정 (직접 태그 입력)</option><option value="ai">AI 지정 (프리셋별 배경·색상 자동 추가)</option></select></Field></div>
      {draft.background === 'custom' && <Field label="사용자 지정 배경 태그" hint="모든 프리셋 프롬프트에 공통으로 추가할 배경 태그를 직접 적어 주세요."><input value={draft.backgroundPrompt ?? ''} onChange={event => change('backgroundPrompt', event.target.value)} placeholder="예: simple background, gradient background, bedroom, sunlight" spellCheck={false} /></Field>}
      <div className="form-grid">{number('width', '기본 가로 픽셀', 64, 4096, 64)}{number('height', '기본 세로 픽셀', 64, 4096, 64)}</div>
      <p className="field-hint" style={{ marginTop: '-6px' }}>해상도를 지시하지 않았을 때 기본적으로 들어가는 크기에요.</p>
      <div className="form-grid">{number('steps', 'Steps', 1, 50)}{number('guidance', 'Prompt Guidance (CFG)', 0, draft.model.startsWith('v5') ? 10 : 20, 0.1, draft.model.startsWith('v5') ? 'V5: 최대 10' : undefined)}{number('cfgRescale', 'CFG 스케일링 (Guidance Rescale)', 0, 1, 0.05, '0 ~ 1 · 색감 타는 현상 완화 (기본 0)')}</div>
      <div className="form-grid"><Field label="Sampler" hint={draft.model.startsWith('v5') && draft.sampler === 'ddim_v3' ? 'V5에서는 DDIM 이외의 sampler를 선택해 주세요.' : undefined}><select value={draft.sampler} onChange={event => change('sampler', event.target.value)}>{['k_euler_ancestral', 'k_euler', 'k_dpmpp_2s_ancestral', 'k_dpmpp_2m', 'k_dpmpp_sde', 'k_dpmpp_2m_sde', 'ddim_v3'].map(value => <option value={value} key={value} disabled={value === 'ddim_v3' && draft.model.startsWith('v5')}>{value}</option>)}</select></Field><Field label="전체 기본 Seed" hint="프리셋별 고정 Seed가 없을 때만 사용돼요. 비워 두면 무작위예요."><input type="number" min={0} max={4294967295} value={draft.seed ?? ''} placeholder="무작위" onChange={event => change('seed', event.target.value === '' ? null : Number(event.target.value))} /></Field></div>
      <section className="form-section"><h3>대량 생성 및 Anlas 허용</h3>{number('delayMs', '요청 사이 대기 시간 (ms)', 0, 120000, 100)}<Toggle label="사용 가능한 계정으로 자동 전환" checked={draft.autoSwitchAccounts} onChange={value => change('autoSwitchAccounts', value)} />{number('minQuotaPercent', '계정 전환 기준 (%)', 0, 100, 1, '남은 무료 생성량이 이 기준 이하면 다음 계정을 확인해요.')}<Toggle label="무료 범위 초과 생성 허용 (Anlas 사용)" hint="켜면 Opus 무료 범위(1,048,576px · 28 Steps)보다 큰 고해상도(예: 1024×1536)나 AI 자동 레퍼런스 생성을 허용해요." checked={draft.allowAnlas} onChange={value => change('allowAnlas', value)} /><Toggle label="레퍼런스 생성 시 Anlas 사용 확인창 띄우기" hint="끄면 ‘더 이상 묻지 않기’ 상태가 되어 레퍼런스가 켜져 있어도 바로 생성해요." checked={askRefAnlas} onChange={value => { setAskRefAnlas(value); setSkipReferenceAnlasConfirm(!value); }} /></section>
      <section className="form-section"><h3>내보내기 기본값</h3><div className="form-grid">{number('exportQuality', 'WebP 품질', 1, 100)}{number('exportMaxSide', '긴 변 최대 크기 (px)', 0, 8192, 1, '0은 원본 크기 유지')}</div></section>
      <section className="form-section">
        <h3>자동 업데이트 알림 (GitHub)</h3>
        <div className="style-save-row">
          <Field label="GitHub 저장소" hint="예: owner/nai-studio 또는 GitHub 주소. 새 Release가 올라오면 상단에 알림을 띄워요.">
            <input value={draft.githubRepo ?? ''} onChange={event => change('githubRepo', event.target.value)} placeholder="예: owner/nai-studio" spellCheck={false} />
          </Field>
          <Button busy={checkingUpdate} onClick={() => void (async () => { setCheckingUpdate(true); try { await api('/api/settings', 'POST', draft); setSaved(true); setUpdateInfo(await api<UpdateCheckResult>('/api/update-check?force=1')); } finally { setCheckingUpdate(false); } })()}><RefreshCw size={15} />확인</Button>
        </div>
        {updateInfo && <p className="field-hint">{!updateInfo.configured ? 'GitHub 저장소 주소를 입력하고 확인을 눌러 주세요.' : updateInfo.error ? `확인 실패: ${updateInfo.error}` : updateInfo.updateAvailable ? `새 버전 v${updateInfo.latestVersion}이 출시되었어요! (현재 v${updateInfo.currentVersion})` : `최신 버전을 사용 중이에요 (v${updateInfo.currentVersion}${updateInfo.latestVersion ? ` · 최신 v${updateInfo.latestVersion}` : ''}).`}</p>}
      </section>
    </div>}
    {tab === 'theme' && <ThemePickerPanel current={theme} onSelect={onSelectTheme} />}
    {tab === 'modules' && <ModulesPanel state={state} refresh={refresh} />}
    {tab === 'llm' && <LlmSettingsPanel state={state} refresh={refresh} />}
    {tab === 'accounts' && <AccountsPanel state={state} refresh={refresh} />}
    {tab === 'integration' && <IntegrationPanel />}
  </Dialog>;
}

function AccountsPanel({ state, refresh }: { state: StudioState; refresh: () => Promise<void> }) {
  const [name, setName] = useState(''); const [token, setToken] = useState('');
  const task = useTask(refresh);
  return <div className="settings-content"><p className="section-description">NovelAI의 Persistent API Token으로 연결해요. 여러 계정을 등록하면 설정한 순서로 사용할 수 있어요.</p><ErrorNotice message={task.error} />
    {state.accounts.length === 0 && <EmptyState icon={<KeyRound size={28} />} title="연결된 계정이 없어요">아래에서 사용할 NovelAI 계정을 추가해 주세요.</EmptyState>}
    <div className="accounts-list">{state.accounts.map(account => <AccountRow account={account} key={account.id} isActive={account.id === state.activeAccountId} refresh={refresh} />)}</div>
    <form className="form-section" onSubmit={event => { event.preventDefault(); void task.run(async () => { await api('/api/accounts', 'POST', { name: name.trim(), token: token.trim() }); setName(''); setToken(''); }); }}><h3>계정 추가</h3><Field label="계정 이름"><input value={name} onChange={event => setName(event.target.value)} placeholder="예: 기본 계정" required autoComplete="off" /></Field><Field label="Persistent API Token"><input type="password" value={token} onChange={event => setToken(event.target.value)} placeholder="토큰을 붙여 넣으세요" required autoComplete="new-password" spellCheck={false} /></Field><Button type="submit" variant="primary" busy={task.busy}><Plus size={16} />계정 추가</Button></form>
  </div>;
}

function AccountRow({ account, isActive, refresh }: { account: Account; isActive: boolean; refresh: () => Promise<void> }) {
  const [name, setName] = useState(account.name); const [priority, setPriority] = useState(account.priority);
  const task = useTask(refresh);
  const statuses = { unchecked: '확인 전', ready: '사용 가능', exhausted: '할당량 소진', invalid: '토큰 확인 필요', error: '연결 오류' };
  return <div className="account-row"><div className="account-heading"><div><strong>{account.name}</strong>{isActive && <span className="tag accent">현재 사용</span>}</div><span className={`status-dot ${account.status === 'ready' ? 'ready' : ''}`}>{statuses[account.status]}</span></div><div className="account-summary"><span>{account.tokenHint}</span><span>{account.tier === 3 ? 'Opus' : account.tier === null ? '구독 확인 전' : 'Opus 구독 필요'}</span><span>무료 잔량 {account.quota === null ? '확인 전' : `${account.quota}%`}</span><span>Anlas {account.anlas === null ? '—' : account.anlas.toLocaleString()}</span></div>{account.error && <p className="error-text">{account.error}</p>}<div className="form-grid"><Field label="이름"><input value={name} onChange={event => setName(event.target.value)} onBlur={() => { if (name !== account.name && name.trim()) void task.run(() => api(`/api/accounts/${account.id}`, 'PATCH', { name: name.trim() })); }} /></Field><Field label="사용 순서"><input type="number" value={priority} min={0} onChange={event => setPriority(Number(event.target.value))} onBlur={() => { if (priority !== account.priority) void task.run(() => api(`/api/accounts/${account.id}`, 'PATCH', { priority })); }} /></Field></div><Toggle label="자동 생성에 사용" checked={account.enabled} onChange={enabled => void task.run(() => api(`/api/accounts/${account.id}`, 'PATCH', { enabled }))} /><div className="button-row"><Button busy={task.busy} onClick={() => void task.run(() => api(`/api/accounts/${account.id}/check`, 'POST'))}><RefreshCw size={15} />연결 확인</Button><Button disabled={isActive || !account.enabled || account.tier !== 3} onClick={() => void task.run(() => api(`/api/accounts/${account.id}/activate`, 'POST'))}>현재 계정으로</Button><IconButton label={`${account.name} 계정 삭제`} onClick={() => void task.run(() => api(`/api/accounts/${account.id}`, 'DELETE'))}><Trash2 size={16} /></IconButton></div><ErrorNotice message={task.error} /></div>;
}

interface IntegrationInfo { codexConfig: string; antigravityConfig: string; instructions: string; examplePrompt: string; }
interface RisuIntegrationInfo { url: string; transport: 'streamable-http'; }

function RisuIntegrationPanel() {
  const [details, setDetails] = useState<RisuIntegrationInfo | null>(null);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle');
  const address = useRef<HTMLInputElement>(null);
  const task = useTask();
  const load = () => task.run(async () => {
    setCopyStatus('idle');
    setDetails(await api<RisuIntegrationInfo>('/api/integration/risuai', 'POST', {}));
  });
  useEffect(() => { void load(); }, []);
  async function copyAddress() {
    if (!details) return;
    setCopyStatus('copying');
    try {
      await navigator.clipboard.writeText(details.url);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('manual');
      address.current?.focus();
      address.current?.select();
    }
  }
  return <section className="form-section" aria-labelledby="tool-connection-title">
    <h3 id="tool-connection-title">툴 연결</h3>
    <p className="field-hint">HTTP MCP를 지원하는 외부 도구에서 스튜디오 툴을 직접 연결할 때 사용하는 주소예요. (캐싱 효율은 내장 AI 에이전트 사용을 권장해요.)</p>
    <ErrorNotice message={task.error} />
    {details ? <>
      <Field label="MCP HTTP 연결 주소" hint="이 주소에는 연결 인증 정보가 포함돼요. 다른 사람에게 공유하지 마세요.">
        <input ref={address} value={details.url} readOnly autoComplete="off" spellCheck={false} onFocus={event => event.currentTarget.select()} />
      </Field>
      <div className="button-row"><Button variant="primary" busy={copyStatus === 'copying'} onClick={() => void copyAddress()}>{copyStatus === 'copied' ? <Check size={16} /> : <Copy size={16} />}연결 주소 복사</Button></div>
      {copyStatus !== 'idle' && <p className="field-hint" role="status">{copyStatus === 'copied' ? '연결 주소를 복사했어요.' : '자동 복사를 사용할 수 없어요. 선택된 주소를 Ctrl+C로 직접 복사해 주세요.'}</p>}
    </> : <Button busy={task.busy} onClick={() => void load()}><RefreshCw size={16} />{task.error ? '툴 연결 주소 다시 불러오기' : '툴 연결 주소 불러오기'}</Button>}
  </section>;
}

function IntegrationPanel() {
  const [details, setDetails] = useState<IntegrationInfo | null>(null);
  const task = useTask();
  useEffect(() => { void task.run(async () => setDetails(await api<IntegrationInfo>('/api/integration'))); }, []);
  return <div className="settings-content">
    <div className="inline-note"><Cable size={20} /><p>외부 AI 앱(Codex·Antigravity 등)과 MCP로 연결해 캐릭터 시트·프리셋·생성 작업을 연동할 수 있어요.</p></div>
    <ErrorNotice message={task.error} />
    {details ? <><div className="section-heading"><h3>Codex MCP 설정</h3><CopyButton value={details.codexConfig} /></div><pre className="code-block">{details.codexConfig}</pre><div className="section-heading"><h3>Antigravity MCP 설정</h3><CopyButton value={details.antigravityConfig} /></div><pre className="code-block">{details.antigravityConfig}</pre></> : <p className="muted">{task.busy ? '연결 정보를 불러오는 중…' : '연결 정보를 불러오지 못했어요.'}</p>}
    <RisuIntegrationPanel />
  </div>;
}
