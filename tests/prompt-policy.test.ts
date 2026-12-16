import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, type Model } from '../src/shared/types.js';
import { inspectPromptPlan, validatePromptPlan } from '../src/server/prompt-policy.js';

type PromptPlan = Parameters<typeof inspectPromptPlan>[0] & { design: NonNullable<Parameters<typeof inspectPromptPlan>[0]['design']> };

function fixture(model: Model = 'v4.5-full') {
  const settings = { ...DEFAULT_SETTINGS, model };
  const hybrid = model.startsWith('v5');
  const plan: PromptPlan = {
    targetModel: model, negativeTags: '',
    design: {
      concept: '프롬프트 정책 검증용 성인 캐릭터',
      sourceFacts: ['갈색 눈과 검은 재킷.'], inferences: [],
      naturalLanguage: hybrid ? 'Her jacket lies open over her shirt.' : '',
      identity: {
        body: { description: '성인 여성', tags: '1girl' },
        face: { description: '둥근 얼굴', tags: 'round face' },
        hair: { description: '갈색 단발', tags: 'brown hair, bob cut' },
        eyes: { description: '갈색 눈', tags: 'brown eyes' },
        skin: { description: '주근깨', tags: 'freckles' },
        outfit: { description: '검은 재킷과 흰 셔츠', tags: 'black jacket, white shirt' },
        accessories: { description: '장신구 없음', tags: '' },
      },
      personality: { disposition: '차분함', socialBehavior: '신중함', emotionalTension: '없음', expressionHabits: ['손으로 소매를 만진다.'] },
    },
    presets: [{ key: 'neutral', prompt: 'closed mouth', negativePrompt: '', naturalLanguage: hybrid ? 'Her fingertips rest against the edge of her sleeve.' : '' }],
  };
  return { plan, settings };
}

test('natural sentences, punctuation, and uppercase are allowed without hard syntax rejections', () => {
  for (const prompt of [
    'She has brown eyes and wears a black jacket.',
    'her eyes are lowered!',
    'lips slightly open as if ready to answer',
    'closed mouth\nlooking at viewer',
  ]) {
    const { plan, settings } = fixture();
    plan.presets[0]!.prompt = prompt;
    assert.doesNotThrow(() => validatePromptPlan(plan, settings), prompt);
  }
});

test('NAI emphasis is accepted while SD weights and unfinished emphasis are rejected', () => {
  const { plan, settings } = fixture();
  for (const tags of ['1.2::brown eyes::', '{{brown eyes}}', '[brown eyes]', '-1::blue eyes::, brown eyes']) {
    plan.design.identity.eyes.tags = tags;
    assert.doesNotThrow(() => validatePromptPlan(plan, settings), tags);
  }
  for (const tags of ['(brown eyes:1.2)', '1.2::brown eyes', '::brown eyes::', 'strong::brown eyes::', '{{brown eyes}', '[brown eyes}']) {
    plan.design.identity.eyes.tags = tags;
    assert.throws(() => validatePromptPlan(plan, settings), tags);
  }
});

test('naturalLanguage is optional on both V4.5 and V5 models', () => {
  for (const model of ['v4.5-full', 'v4.5-curated'] as const) {
    const { plan, settings } = fixture(model);
    assert.doesNotThrow(() => validatePromptPlan(plan, settings));
    plan.design.naturalLanguage = 'Her collar lies flat beneath her jacket.';
    plan.presets[0]!.naturalLanguage = 'She holds the edge of her sleeve.';
    assert.doesNotThrow(() => validatePromptPlan(plan, settings));
  }
  for (const model of ['v5-full', 'v5-curated'] as const) {
    const { plan, settings } = fixture(model);
    assert.doesNotThrow(() => validatePromptPlan(plan, settings));
    delete plan.design.naturalLanguage;
    delete plan.presets[0]!.naturalLanguage;
    assert.doesNotThrow(() => validatePromptPlan(plan, settings));
  }
});

test('V5 prose allows free punctuation and text without hard syntax rejections', () => {
  const { plan, settings } = fixture('v5-full');
  for (const text of ['Text: She holds the edge of her sleeve.', 'She holds her sleeve. | Her gaze is lowered.']) {
    plan.presets[0]!.naturalLanguage = text;
    assert.doesNotThrow(() => validatePromptPlan(plan, settings), text);
  }
});

test('separate prose cannot bypass user-controlled style, quality or background protection', () => {
  const { plan, settings } = fixture('v5-full');
  for (const text of ['Render her in watercolor.', 'Use masterpiece quality.', 'Place her on a white background.']) {
    plan.design.naturalLanguage = text;
    assert.throws(() => validatePromptPlan(plan, settings), /화풍·품질·배경/);
  }
});

test('individual identity blocks may omit tags without inventing terms, but the entire identity cannot be empty', () => {
  const { plan, settings } = fixture();
  for (const part of Object.values(plan.design.identity)) part.tags = '';
  plan.design.identity.body.tags = '1girl';
  assert.doesNotThrow(() => validatePromptPlan(plan, settings));
  plan.design.identity.body.tags = '';
  assert.throws(() => validatePromptPlan(plan, settings), /외형 전체/);
});

test('syntax inspection does not claim an unlisted phrase is an invalid or verified training tag', () => {
  const { plan, settings } = fixture();
  plan.design.identity.eyes.tags = 'unlisted specimen feature';
  assert.doesNotThrow(() => validatePromptPlan(plan, settings));
  assert.ok(inspectPromptPlan(plan, settings).every(issue => issue.severity !== 'error'));
  // Tag existence and meaning require the lookup workflow; passing syntax is not verification.
});

test('duplicate and conflicting instructions produce review issues without pretending to judge artistic intent', () => {
  const { plan, settings } = fixture();
  plan.design.identity.eyes.tags = 'brown eyes, brown eyes, tareme, tsurime';
  plan.negativeTags = 'brown eyes';
  plan.presets[0]!.prompt = 'open mouth, closed mouth';
  const issues = inspectPromptPlan(plan, settings);
  assert.ok(issues.length >= 4, 'Duplicate, positive/negative overlap and both conflicting pairs should be visible');
  assert.ok(issues.every(issue => issue.severity === 'review'));
  assert.doesNotThrow(() => validatePromptPlan(plan, settings));
});

test('inspectPromptPlan does not report false shared-design contradictions for detached presets', () => {
  const { plan, settings } = fixture('v5-full');
  plan.design.identity.outfit.tags = 'school uniform, black jacket';
  plan.design.identity.eyes.tags = 'brown eyes, tareme';
  plan.negativeTags = 'swimsuit';
  plan.presets = [{
    key: 'beach_alt',
    prompt: '1girl, swimsuit, tsurime, beach',
    negativePrompt: 'school uniform',
    naturalLanguage: 'She wears a bright swimsuit at the beach.',
    detachCharacterDesign: true,
  } as PromptPlan['presets'][number]];

  const issues = inspectPromptPlan(plan, settings);
  assert.deepEqual(issues, [], `detached preset should not inherit shared character tags/negatives into contradiction review: ${JSON.stringify(issues)}`);
});
