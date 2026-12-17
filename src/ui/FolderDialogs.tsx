import { useState } from 'react';
import { Download, FolderPlus, Palette, RotateCcw, Save, Trash2 } from 'lucide-react';
import type { Project, ProjectFolder, StylePreset } from '../shared/types';
import { api } from './api';
import { Button, Dialog, ErrorNotice, Field, useTask } from './components';

export function FolderSelect({ folders, value, onChange, label = '저장할 폴더', disabled = false }: { folders: ProjectFolder[]; value: string | null; onChange: (id: string | null) => void; label?: string; disabled?: boolean }) {
  const missing = value !== null && !folders.some(folder => folder.id === value);
  return <Field label={label} hint={missing ? '선택한 폴더가 삭제됐어요. 저장할 폴더를 다시 선택해 주세요.' : undefined}><select value={value ?? ''} disabled={disabled} onChange={event => onChange(event.target.value || null)}>{missing && <option value={value!} disabled>삭제된 폴더 · 다시 선택하세요</option>}<option value="">미분류</option>{folders.map(folder => <option value={folder.id} key={folder.id}>{folder.name}</option>)}</select></Field>;
}

export function FolderDialog({ folder, count, styles = [], onOpenRollback, onClose, onSaved, onRemoved, refresh }: { folder?: ProjectFolder; count: number; styles?: StylePreset[]; onOpenRollback?: () => void; onClose: () => void; onSaved: (folder: ProjectFolder) => void; onRemoved: (id: string) => void; refresh: () => Promise<void> }) {
  const [name, setName] = useState(folder?.name ?? '');
  const [stylePresetId, setStylePresetId] = useState<string>(folder?.stylePresetId ?? '');
  const validStylePresetId = stylePresetId && styles.some(s => s.id === stylePresetId) ? stylePresetId : '';
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [styleNotice, setStyleNotice] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);
  const task = useTask();
  return <Dialog title={folder ? '폴더 관리' : '폴더 만들기'} subtitle="봇이나 작품별로 캐릭터를 묶고 폴더 화풍·롤백을 관리해요." onClose={onClose}>
    <form className="stack" onSubmit={event => { event.preventDefault(); void task.run(async () => { const saved = await api<ProjectFolder>(folder ? `/api/folders/${folder.id}` : '/api/folders', folder ? 'PATCH' : 'POST', { name: name.trim() }); await refresh(); onSaved(saved); }); }}>
      <Field label="폴더 이름"><input required maxLength={160} value={name} onChange={event => setName(event.target.value)} placeholder="예: 혈귀강호" /></Field>
      <ErrorNotice message={task.error} /><div className="button-row end"><Button onClick={onClose}>취소</Button><Button type="submit" variant="primary" busy={task.busy} disabled={!name.trim()}>{folder ? <Save size={16} /> : <FolderPlus size={16} />}{folder ? '이름 저장' : '폴더 만들기'}</Button></div>
    </form>
    {folder && <section className="form-section" style={{ marginTop: '20px' }}>
      <div className="section-heading">
        <h3>폴더별 화풍 프리셋 지정</h3>
        {onOpenRollback && <Button variant="ghost" onClick={onOpenRollback}><RotateCcw size={14} />폴더 전체 롤백</Button>}
      </div>
      <Field
        label="이 폴더에 적용할 화풍 프리셋"
        hint={styles.length ? '설정 → 화풍·퀄리티 보관함에 저장해 둔 프리셋을 폴더에 일괄 지정할 수 있어요. 앞으로 이 폴더에 추가되는 새 캐릭터도 기본으로 따라와요.' : '먼저 [설정 → 화풍·퀄리티]에서 화풍 프리셋을 1개 이상 보관해 주세요.'}
      >
        <select value={validStylePresetId} onChange={e => { setStylePresetId(e.target.value); setStyleNotice(''); }}>
          <option value="">스튜디오 기본 화풍 사용 (지정 해제)</option>
          {styles.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </Field>
      <label className="ref-dont-ask-row">
        <input type="checkbox" checked={overwriteExisting} onChange={e => setOverwriteExisting(e.target.checked)} />
        <span>지정한 캐릭터 포함 덮어쓰기 (체크 안 하면 이미 개별 화풍이 지정된 캐릭터는 건드리지 않아요)</span>
      </label>
      {styleNotice && <p className="selection-notice" role="status">{styleNotice}</p>}
      <div className="button-row end">
        <Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => {
          const res = await api<{ updated: number; skipped: number }>(`/api/folders/${folder.id}/style`, 'POST', {
            stylePresetId: validStylePresetId || null,
            overwriteExisting,
          });
          await refresh();
          setStyleNotice(`화풍 적용 완료: ${res.updated}명 변경됨${res.skipped > 0 ? ` · 기존 유지 ${res.skipped}명` : ''}`);
        })}><Palette size={15} />폴더에 화풍 적용</Button>
      </div>
    </section>}
    {folder && <section className="form-section" style={{ marginTop: '14px' }}>
      <div className="section-heading">
        <h3>폴더 내용물 통째로 내보내기</h3>
      </div>
      <p className="field-hint">이 폴더 안의 캐릭터 시트·프리셋 설정·완성 이미지·참고 이미지를 하나의 ZIP 파일로 통째로 백업해요.</p>
      <div className="button-row end">
        <a
          className={`button ${count === 0 ? 'disabled' : ''}`}
          href={count > 0 ? `/api/folders/${folder.id}/export-bundle` : undefined}
          download
          aria-disabled={count === 0}
          onClick={event => { if (count === 0) event.preventDefault(); }}
        >
          <Download size={15} />폴더 내용물 통째로 내보내기 (.zip)
        </a>
      </div>
    </section>}
    {folder && <div className="folder-delete-section">
      <p><strong>폴더만 삭제</strong>하면 캐릭터 {count}명과 에셋은 미분류에 안전하게 남아요.</p>
      <div className="button-row">
        <Button variant="danger" busy={task.busy} onClick={() => void task.run(async () => { await api(`/api/folders/${folder.id}`, 'DELETE'); await refresh(); onRemoved(folder.id); })}><Trash2 size={15} />폴더만 삭제</Button>
        {count > 0 && (!confirmAll ? (
          <Button variant="danger" busy={task.busy} onClick={() => setConfirmAll(true)}><Trash2 size={15} />폴더 + 내부 캐릭터 {count}명 통째로 삭제</Button>
        ) : (
          <Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => { await api(`/api/folders/${folder.id}?deleteProjects=1`, 'DELETE'); await refresh(); onRemoved(folder.id); })}><Trash2 size={15} />정말로 {count}명 모두 삭제 실행</Button>
        ))}
      </div>
    </div>}
  </Dialog>;
}

export function MoveProjectDialog({ project, folders, onClose, onMoved, refresh }: { project: Project; folders: ProjectFolder[]; onClose: () => void; onMoved: (folderId: string | null) => void; refresh: () => Promise<void> }) {
  const [folderId, setFolderId] = useState<string | null>(project.folderId ?? null); const task = useTask();
  const validFolder = folderId === null || folders.some(folder => folder.id === folderId);
  return <Dialog title="캐릭터 폴더 이동" subtitle={project.name} onClose={onClose}>
    <form className="stack" onSubmit={event => { event.preventDefault(); if (!validFolder) return; void task.run(async () => { await api('/api/projects/move', 'POST', { projectIds: [project.id], folderId }); await refresh(); onMoved(folderId); }); }}>
      <FolderSelect folders={folders} value={folderId} onChange={setFolderId} label="이동할 폴더" />
      <p className="field-hint">시트·프리셋·이미지 이력을 그대로 옮겨요.</p><ErrorNotice message={task.error} /><div className="button-row end"><Button onClick={onClose}>취소</Button><Button type="submit" variant="primary" busy={task.busy} disabled={!validFolder || folderId === (project.folderId ?? null)}>이동</Button></div>
    </form>
  </Dialog>;
}
