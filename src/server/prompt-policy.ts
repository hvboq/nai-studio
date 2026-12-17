import type { CharacterDesignInput, Model, Settings } from '../shared/types.js';
import { validateAgentTags } from './validation.js';

type PromptPlan = {
  targetModel: Model;
  design?: CharacterDesignInput;
  negativeTags?: string;
  presets: { key: string; prompt: string; framing?: string; background?: string; naturalLanguage?: string; negativePrompt?: string; detachCharacterDesign?: boolean }[];
};
export interface PromptIssue { field: string; severity: 'error' | 'review'; message: string }

/** Inspect syntax, not whether an arbitrary phrase exists in a model's training data. */
function tagIssues(value: string, field: string, allowBackground = false): PromptIssue[] {
  const issues: PromptIssue[] = [];
  const add = (message: string, severity: PromptIssue['severity'] = 'error') => issues.push({ field, severity, message });
  if (!value.trim()) return issues;
  try { validateAgentTags(value, { allowBackground }); } catch (error) { add((error as Error).message); }
  if (/\([^()]+:\s*[-+]?\d+(?:\.\d+)?\)/.test(value)) add('Stable Diffusion의 (tag:1.2) 구문을 쓰지 마세요. 필요한 경우 NAI의 1.2::tag:: 구문을 사용하세요.');
  const pairs: Record<string, string> = { '{': '}', '[': ']' }, stack: string[] = [];
  for (const ch of value) {
    if (pairs[ch]) stack.push(pairs[ch]!);
    else if (ch === '}' || ch === ']') { if (stack.pop() !== ch) { add('태그 강조 괄호가 맞지 않습니다.'); break; } }
  }
  if (stack.length) add('태그 강조 괄호가 닫히지 않았습니다.');
  const markerCount = (value.match(/::/g) ?? []).length;
  if (markerCount % 2) add('수치 강조는 숫자::태그::처럼 시작과 끝을 모두 작성하세요.');
  else if (value.replace(/[-+]?\d+(?:\.\d+)?::(?:(?!::)[\s\S])+?::/g, '').includes('::')) add('수치 강조의 시작에는 숫자가 필요합니다. 1.2::태그::처럼 작성하세요.');
  const stripped = value.replace(/[-+]?\d+(?:\.\d+)?::/g, '').replace(/::|[{}\[\]]/g, '');
  const tags = stripped.split(',').map(tag => tag.trim()).filter(Boolean);
  if (new Set(tags).size !== tags.length) add('같은 태그가 반복돼요. 의도 없는 중복은 제거하세요.', 'review');
  return issues;
}

function naturalLanguageIssues(value: string, field: string, allowBackground = false): PromptIssue[] {
  if (!value.trim()) return [];
  const issues: PromptIssue[] = [];
  try { validateAgentTags(value, { allowBackground }); } catch (error) { issues.push({ field, severity: 'error', message: (error as Error).message }); }
  if (/\b(?:because|backstory|personality|symbolizes|symbolises|as if|rather than)\b/i.test(value)) issues.push({ field, severity: 'review', message: '배경 이야기·성격 설명·비유 대신 한 장에 실제로 보이는 눈·입·손·의상의 관계를 쓰세요.' });
  return issues;
}

function bareTags(value: string): Set<string> {
  return new Set(value.replace(/[-+]?\d+(?:\.\d+)?::|::|[{}\[\]]/g, '').split(',').map(tag => tag.trim().toLowerCase()).filter(Boolean));
}

export function inspectPromptPlan(plan: PromptPlan, settings: Settings): PromptIssue[] {
  const issues: PromptIssue[] = [];
  const allowBackground = settings.background === 'ai';
  let commonTags = '';
  if (plan.design) {
    const identity = Object.entries(plan.design.identity);
    commonTags = identity.map(([, part]) => part.tags).join(', ');
    if (!commonTags.replace(/[,\s]/g, '')) issues.push({ field: 'design.identity', severity: 'error', message: '외형 전체에 실제 생성용 태그가 필요합니다. 각 블록에 없는 태그를 억지로 만들 필요는 없어요.' });
    for (const [key, part] of identity) issues.push(...tagIssues(part.tags, `design.identity.${key}.tags`));
    issues.push(...naturalLanguageIssues(plan.design.naturalLanguage ?? '', 'design.naturalLanguage'));
  }
  issues.push(...tagIssues(plan.negativeTags ?? '', 'negativeTags'));
  for (const preset of plan.presets) {
    const field = `presets.${preset.key}`;
    if (!allowBackground && preset.background?.trim()) {
      issues.push({ field: `${field}.background`, severity: 'error', message: '현재 배경 설정이 ‘AI 지정’이 아니므로 프리셋별 배경 태그를 작성할 수 없습니다.' });
    }
    issues.push(
      ...tagIssues(preset.prompt, `${field}.prompt`, allowBackground),
      ...tagIssues(preset.framing ?? '', `${field}.framing`, allowBackground),
      ...tagIssues(preset.background ?? '', `${field}.background`, allowBackground),
      ...tagIssues(preset.negativePrompt ?? '', `${field}.negativePrompt`, allowBackground),
      ...naturalLanguageIssues(preset.naturalLanguage ?? '', `${field}.naturalLanguage`, allowBackground),
    );
    const detached = Boolean(preset.detachCharacterDesign);
    const positive = bareTags(detached ? preset.prompt : `${commonTags}, ${preset.prompt}`);
    const negative = bareTags(detached ? (preset.negativePrompt ?? '') : `${plan.negativeTags ?? ''}, ${preset.negativePrompt ?? ''}`);
    for (const tag of positive) if (negative.has(tag)) issues.push({ field, severity: 'review', message: `“${tag}”가 캐릭터의 긍정·부정 지시에 동시에 있어요. 의도한 표현인지 확인하세요.` });
    for (const [a, b] of [['open mouth', 'closed mouth'], ['eyes closed', 'wide-eyed'], ['tareme', 'tsurime'], ['looking at viewer', 'averting eyes']]) {
      if (positive.has(a!) && positive.has(b!)) issues.push({ field, severity: 'review', message: `“${a}”와 “${b}”가 함께 있어요. 고정 구조와 일시적인 감정을 구분하고 의도한 비대칭이 아니라면 정리하세요.` });
    }
  }
  return issues;
}

export function validatePromptPlan(plan: PromptPlan, settings: Settings): void {
  const errors = inspectPromptPlan(plan, settings).filter(issue => issue.severity === 'error');
  if (errors.length) throw new Error(errors.map(issue => `${issue.field}: ${issue.message}`).join('\n'));
}
