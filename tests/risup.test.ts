import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp } from '../src/server/index.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import { evaluateCbs, parseRisuPresetFile, parseToggleDefinitions, renderRisuPresetPrompt } from '../src/server/risup.js';
import type { LlmRunState, RisuPromptPresetSummary } from '../src/shared/types.js';

test('parseToggleDefinitions parses groups, selects, booleans, texts, and dividers', () => {
  const raw = `
langg=RP언어=select=한출,영출,일출
=OOC 모드=group
OOC=OOC 모드
customPOV=커스텀시점=text
=구분선=divider
==groupEnd
`;
  const controls = parseToggleDefinitions(raw);
  assert.deepEqual(controls, [
    { kind: 'select', key: 'langg', label: 'RP언어', options: ['한출', '영출', '일출'] },
    { kind: 'group', label: 'OOC 모드' },
    { kind: 'boolean', key: 'OOC', label: 'OOC 모드' },
    { kind: 'text', key: 'customPOV', label: '커스텀시점' },
    { kind: 'divider', label: '구분선' },
    { kind: 'groupEnd' },
  ]);
});

test('evaluateCbs handles #if, #if_pure, #when, {{? expr}}, equal, getglobalvar, and comments', () => {
  const tpl = `
{{// hidden comment}}
{{#if_pure {{? {{getglobalvar::toggle_langg}} == 0}}}}한국어 출력{{/if}}
{{#if_pure {{? {{getglobalvar::toggle_langg}} == 1}}}}English output{{/if}}
{{#if {{equal::{{getglobalvar::toggle_OOC}}::1}}}}OOC ON{{/if}}
{{#when::keep::{{equal::{{getglobalvar::toggle_mode}}::2}}}}MODE_2{{:else}}OTHER_MODE{{/when}}
`;
  const r1 = evaluateCbs(tpl, { toggle_langg: '0', toggle_OOC: '1', toggle_mode: '2' });
  assert.ok(r1.includes('한국어 출력'));
  assert.equal(r1.includes('English output'), false);
  assert.ok(r1.includes('OOC ON'));
  assert.ok(r1.includes('MODE_2'));
  assert.equal(r1.includes('hidden comment'), false);

  const r2 = evaluateCbs(tpl, { toggle_langg: '1', toggle_OOC: '0', toggle_mode: '0' });
  assert.equal(r2.includes('한국어 출력'), false);
  assert.ok(r2.includes('English output'));
  assert.equal(r2.includes('OOC ON'), false);
  assert.ok(r2.includes('OTHER_MODE'));
});

test('evaluateCbs handles nested mixed #if/#when blocks with shorthand {{/}} and {{:else}}', () => {
  // False outer block must not be prematurely closed by inner shorthand {{/}}
  assert.equal(evaluateCbs('{{#if 0}}A{{#when::1}}B{{/}}C{{/if}}', {}), '');
  assert.equal(evaluateCbs('{{#when::0}}A{{#if 1}}B{{/}}C{{/when}}', {}), '');
  // True outer block must not steal inner block :else branch
  assert.equal(evaluateCbs('{{#if 1}}A{{#when::0}}B{{:else}}C{{/when}}D{{/if}}', {}), 'ACD');
  assert.equal(evaluateCbs('{{#when::1}}A{{#if 0}}B{{:else}}C{{/if}}D{{/when}}', {}), 'ACD');
  // Outer :else still works when inner block also has :else
  assert.equal(evaluateCbs('{{#if 0}}A{{#when::1}}B{{:else}}C{{/when}}D{{:else}}OUTER_ELSE{{/if}}', {}), 'OUTER_ELSE');
  assert.equal(evaluateCbs('{{#when::0}}A{{#if 1}}B{{:else}}C{{/if}}D{{:else}}OUTER_ELSE{{/when}}', {}), 'OUTER_ELSE');
});

test('evaluateCbs #when preserves empty operands in ::is:: and ::isnot:: comparisons', () => {
  assert.equal(evaluateCbs('{{#when::{{getvar::mode}}::is::nsfw}}NSFW{{/when}}', { mode: '' }), '');
  assert.equal(evaluateCbs('{{#when::{{getvar::mode}}::is::nsfw}}NSFW{{/when}}', { mode: 'nsfw' }), 'NSFW');
  assert.equal(evaluateCbs('{{#when::{{getvar::mode}}::is::}}EMPTY{{/when}}', { mode: 'sfw' }), '');
  assert.equal(evaluateCbs('{{#when::{{getvar::mode}}::is::}}EMPTY{{/when}}', { mode: '' }), 'EMPTY');
  assert.equal(evaluateCbs('{{#when::{{getvar::mode}}::isnot::}}NONEMPTY{{/when}}', { mode: '' }), '');
  assert.equal(evaluateCbs('{{#when::{{getvar::mode}}::isnot::}}NONEMPTY{{/when}}', { mode: 'sfw' }), 'NONEMPTY');
  assert.equal(evaluateCbs('{{#when::toggle::a::or::{{getvar::mode}}::is::nsfw}}HIT{{/when}}', { toggle_a: '0', mode: '' }), '');
  assert.equal(evaluateCbs('{{#when::toggle::a::or::{{getvar::mode}}::is::nsfw}}HIT{{/when}}', { toggle_a: '0', mode: 'nsfw' }), 'HIT');
});

test('renderRisuPresetPrompt shares setvar/settempvar across blocks without mutating preset variables', () => {
  const preset = parseRisuPresetFile('state-share.json', Buffer.from(JSON.stringify({
    name: 'State Share',
    promptTemplate: [
      { type: 'plain', role: 'system', name: 'Init', text: '{{settempvar::tone::dramatic}}{{setvar::phase::2}}' },
      { type: 'plain', role: 'system', name: 'Body', text: '{{#when::vis::phase::2}}Tone: {{gettempvar::tone}}{{/when}}' },
      { type: 'chat', name: 'Chat' },
      { type: 'plain', role: 'user', name: 'Post', text: 'Phase={{getvar::phase}},Tone={{gettempvar::tone}}' },
    ],
  }), 'utf8'));
  const rendered = renderRisuPresetPrompt(preset);
  assert.ok(rendered.rendered.includes('Tone: dramatic'));
  assert.ok(rendered.rendered.includes('Phase=2,Tone=dramatic'));
  assert.equal(preset.variables.phase, undefined);
});

test('RisuAI preset HTTP import, variable toggle update, preview, and injection into built-in agent system prompt', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-risup-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    // 1. Test JSON preset import with beforeChat & afterChat roles + variable toggle + live preview
    const samplePresetJson = JSON.stringify({
      name: '테스트 리스 프리셋',
      customPromptTemplateToggle: 'style=스타일=select=달달,시리어스\nstrict=엄격모드\n',
      promptTemplate: [
        { type: 'plain', role: 'system', name: '스타일', text: '{{#if_pure {{? {{getglobalvar::toggle_style}} == 0}}}}SWEET_MODE{{/if}}{{#if_pure {{? {{getglobalvar::toggle_style}} == 1}}}}SERIOUS_MODE{{/if}}' },
        { type: 'plain', role: 'assistant', name: '사전응답', text: 'ASSISTANT_PRE_BLOCK' },
        { type: 'chat', name: '과거 챗' },
        { type: 'plain', role: 'user', name: '후위지시', text: '{{#if {{equal::{{getglobalvar::toggle_strict}}::1}}}}STRICT_POST_CHAT{{/if}}' },
      ],
    });
    const form = new FormData();
    form.append('file', new Blob([samplePresetJson], { type: 'application/json' }), 'sample.json');
    const impRes = await origFetch(`${baseUrl}/api/llm/risu-presets/import`, {
      method: 'POST',
      headers: { 'x-studio-csrf': csrfToken },
      body: form,
    });
    assert.equal(impRes.status, 201);
    const created = await impRes.json() as RisuPromptPresetSummary;
    assert.equal(created.name, '테스트 리스 프리셋');
    assert.equal(created.controls.length, 2);

    // Activate preset and flip variables
    const patchRes = await origFetch(`${baseUrl}/api/llm/risu-presets/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ enabled: true, variables: { toggle_style: '1', toggle_strict: '1' } }),
    });
    assert.equal(patchRes.status, 200);

    const preview = await (await origFetch(`${baseUrl}/api/llm/risu-presets/${created.id}/preview`)).json() as { rendered: string; activeBlockCount: number };
    assert.ok(preview.rendered.includes('SERIOUS_MODE'));
    assert.ok(preview.rendered.includes('STRICT_POST_CHAT'));
    assert.equal(preview.rendered.includes('SWEET_MODE'), false);

    // 2. Verify active Risu preset preserves exact roles & beforeChat/afterChat positions AND official API params
    const profile = store.addLlmProfile({
      name: 'MockLLM', provider: 'openai-compatible', baseUrl: 'https://mock.risup.local/v1', model: 'gpt-risup', apiKey: 'sk-risup-1234',
      topP: 0.95, maxTokens: 4096, frequencyPenalty: 0.2, presencePenalty: 0.1,
    });
    let capturedBody: { messages?: Array<{ role: string; content: string }>; top_p?: number; max_tokens?: number; frequency_penalty?: number; presence_penalty?: number } = {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '리스 프리셋 확인 완료!' } }],
        usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const started = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '안녕' }),
    })).json() as LlmRunState;

    // Wait for completion
    let finished = started;
    for (let i = 0; i < 40 && finished.status === 'running'; i++) {
      await new Promise(r => setTimeout(r, 25));
      finished = await (await origFetch(`${baseUrl}/api/llm/runs/${started.id}`)).json() as LlmRunState;
    }
    assert.equal(finished.status, 'completed');
    const msgs = capturedBody.messages ?? [];
    // Order: [0]=studio system, [1]=risu system(SERIOUS_MODE), [2]=risu assistant(ASSISTANT_PRE_BLOCK), [3]=user('안녕'), [4]=risu afterChat user(STRICT_POST_CHAT)
    assert.ok(msgs.some(m => m.role === 'system' && m.content.includes('SERIOUS_MODE')));
    assert.ok(msgs.some(m => m.role === 'assistant' && m.content.includes('ASSISTANT_PRE_BLOCK')));
    const userIdx = msgs.findIndex(m => m.role === 'user' && m.content === '안녕');
    const postIdx = msgs.findIndex(m => m.role === 'user' && m.content.includes('STRICT_POST_CHAT'));
    assert.ok(userIdx > 0 && postIdx > userIdx, 'afterChat block must appear after conversation user message');
    assert.equal(capturedBody.top_p, 0.95);
    assert.equal(capturedBody.max_tokens, 4096);
    assert.equal(capturedBody.frequency_penalty, 0.2);
    assert.equal(capturedBody.presence_penalty, 0.1);

    // 2b. Verify Gemini official safetySettings + topP + maxOutputTokens
    const gemProfile = store.addLlmProfile({
      name: 'MockGemini', provider: 'gemini', baseUrl: 'https://mock.gem.local/v1beta', model: 'gemini-2.5-pro', apiKey: 'AIza-gem-1234',
      topP: 0.9, maxTokens: 8192, geminiSafetyThreshold: 'BLOCK_ONLY_HIGH',
    });
    let capturedGemBody: { generationConfig?: { topP?: number; maxOutputTokens?: number }; safetySettings?: Array<{ category: string; threshold: string }> } = {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      capturedGemBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini OK' }] } }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10, totalTokenCount: 50 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const gemStart = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: gemProfile.id, mode: 'chat', instruction: '제미나이 확인' }),
    })).json() as LlmRunState;
    let gemDone = gemStart;
    for (let i = 0; i < 40 && gemDone.status === 'running'; i++) {
      await new Promise(r => setTimeout(r, 25));
      gemDone = await (await origFetch(`${baseUrl}/api/llm/runs/${gemStart.id}`)).json() as LlmRunState;
    }
    assert.equal(gemDone.status, 'completed');
    assert.equal(capturedGemBody.generationConfig?.topP, 0.9);
    assert.equal(capturedGemBody.generationConfig?.maxOutputTokens, 8192);
    assert.equal(capturedGemBody.safetySettings?.length, 4);
    assert.equal(capturedGemBody.safetySettings?.[0]?.threshold, 'BLOCK_ONLY_HIGH');

    // 3. Also verify real .risup binary file if present locally
    const realRisup = 'c:\\Users\\di007\\Downloads\\바드 프롬프트 젬4 1.1.risup';
    if (existsSync(realRisup)) {
      const parsedReal = parseRisuPresetFile('바드 프롬프트 젬4 1.1.risup', readFileSync(realRisup));
      assert.equal(parsedReal.name, '바드 프롬프트 젬4 1.1');
      assert.ok(parsedReal.controls.length >= 40);
      assert.ok(parsedReal.blocks.length >= 100);
      const renderedDefault = renderRisuPresetPrompt(parsedReal);
      assert.ok(renderedDefault.activeBlockCount > 0);
      parsedReal.variables.toggle_OOC = '1';
      const renderedOoc = renderRisuPresetPrompt(parsedReal);
      assert.notEqual(renderedDefault.rendered, renderedOoc.rendered);
    }

    // 3.5 Verify enabling allowMcpAgentCall locks RisuAI preset endpoints (403) and blocks preset injection
    studio.saveSettings({ allowMcpAgentCall: true });
    const lockedPatch = await origFetch(`${baseUrl}/api/llm/risu-presets/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(lockedPatch.status, 403);
    const lockedPreview = await origFetch(`${baseUrl}/api/llm/risu-presets/${created.id}/preview`);
    assert.equal(lockedPreview.status, 403);
    const lockedDel = await origFetch(`${baseUrl}/api/llm/risu-presets/${created.id}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(lockedDel.status, 403);
    let capturedLockedMessages: Array<{ role: string; content: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/chat/completions')) {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
        capturedLockedMessages = parsedBody.messages;
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Locked OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    const lockedRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '잠금 확인' }),
    })).json() as LlmRunState;
    let lockedDone = lockedRun;
    for (let i = 0; i < 40 && lockedDone.status === 'running'; i++) {
      await new Promise(r => setTimeout(r, 25));
      lockedDone = await (await origFetch(`${baseUrl}/api/llm/runs/${lockedRun.id}`)).json() as LlmRunState;
    }
    assert.equal(lockedDone.status, 'completed');
    assert.ok(!capturedLockedMessages.some(m => m.content.includes('SERIOUS_MODE') || m.content.includes('STRICT_POST_CHAT')));

    // 3.6 Built-in Nyoru Studio preset remains usable and active even when allowMcpAgentCall is true
    const builtinPreview = await origFetch(`${baseUrl}/api/llm/risu-presets/builtin-nyoru-studio/preview`);
    assert.equal(builtinPreview.status, 200);
    const builtinEnable = await origFetch(`${baseUrl}/api/llm/risu-presets/builtin-nyoru-studio`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(builtinEnable.status, 200);
    assert.equal(store.getActiveRisuPreset(true)?.id, 'builtin-nyoru-studio');
    studio.saveSettings({ allowMcpAgentCall: false });

    // 4. Delete external preset cleanly (built-in preset stays)
    const delRes = await origFetch(`${baseUrl}/api/llm/risu-presets/${created.id}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(delRes.status, 200);
    const remaining = await (await origFetch(`${baseUrl}/api/llm/risu-presets`)).json() as RisuPromptPresetSummary[];
    assert.ok(remaining.every(p => p.builtin));
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('parseRisuPresetFile rejects truncated MessagePack payloads and blocks __proto__ prototype injection', () => {
  // 1. Truncated MessagePack string: fixmap(1) { "mainPrompt": str8(len=50, actual="hi") }
  const truncatedMsgpack = Buffer.concat([
    Buffer.from([0x81, 0xaa]),
    Buffer.from('mainPrompt', 'utf8'),
    Buffer.from([0xd9, 50]),
    Buffer.from('hi', 'utf8'),
  ]);
  assert.throws(
    () => parseRisuPresetFile('truncated.risup', truncatedMsgpack),
    /올바른 RisuAI 프리셋/,
    'truncated MessagePack string must be rejected instead of silently decoded',
  );

  // 2. MessagePack map with __proto__ key: { "__proto__": { "name": "PROTO_INJECTED" }, "mainPrompt": "hello" }
  const protoInjectedMsgpack = Buffer.concat([
    Buffer.from([0x82, 0xa9]),
    Buffer.from('__proto__', 'utf8'),
    Buffer.from([0x81, 0xa4]),
    Buffer.from('name', 'utf8'),
    Buffer.from([0xae]),
    Buffer.from('PROTO_INJECTED', 'utf8'),
    Buffer.from([0xaa]),
    Buffer.from('mainPrompt', 'utf8'),
    Buffer.from([0xa5]),
    Buffer.from('hello', 'utf8'),
  ]);
  const parsed = parseRisuPresetFile('clean.risup', protoInjectedMsgpack);
  assert.equal(parsed.name, 'clean', '__proto__ map entry must not pollute decoded preset object prototype');
});
