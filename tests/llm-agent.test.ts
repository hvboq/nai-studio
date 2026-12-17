import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp, runAutomation } from '../src/server/index.js';
import { BLOCKED_LLM_METADATA_HOSTS, LlmAgentManager, validateLlmBaseUrlError } from '../src/server/llm-agent.js';
import { mechanicalPlan } from './helpers.js';
import type { GuideModule, LlmProfile, LlmRunState } from '../src/shared/types.js';

async function listenServer(app: Express) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

async function waitForRunDone(baseUrl: string, runId: string, timeoutMs = 5000): Promise<LlmRunState> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/llm/runs/${runId}`);
    assert.equal(res.status, 200);
    const run = await res.json() as LlmRunState;
    if (run.status !== 'running') return run;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for LLM run to finish');
}

test('LLM API keys are encrypted at rest, never leaked, CSRF-guarded, and strictly isolated from MCP', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-sec-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const { server, port, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const secretKey = 'sk-super-secret-llm-key-987654321';

    // 1. CSRF check blocks mutating /api/llm/* without token
    const noCsrf = await origFetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'NoCsrf', provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: secretKey,
      }),
    });
    assert.equal(noCsrf.status, 403);

    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    // 2. Create profile with CSRF succeeds and masks key
    const createdRes = await origFetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({
        name: 'My OpenAI', provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: secretKey,
      }),
    });
    assert.equal(createdRes.status, 201);
    const profile = await createdRes.json() as LlmProfile;
    assert.equal(profile.keyHint, '••••4321');
    assert.equal(JSON.stringify(profile).includes(secretKey), false);

    // 3. /api/state and /api/llm/profiles never leak the raw key
    const stateText = await (await origFetch(`${baseUrl}/api/state`)).text();
    assert.equal(stateText.includes(secretKey), false);
    assert.equal(stateText.includes('llm_profiles'), false);
    const profilesText = await (await origFetch(`${baseUrl}/api/llm/profiles`)).text();
    assert.equal(profilesText.includes(secretKey), false);

    // 4. SQLite file on disk never stores plaintext API key
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const sqliteRaw = readFileSync(path.join(dir, 'studio.sqlite'));
    assert.equal(sqliteRaw.includes(Buffer.from(secretKey, 'utf8')), false);

    // 5. External MCP has ZERO LLM profile/key management tools and blocks run_studio_agent by default
    const risuInfo = await (await origFetch(`${baseUrl}/api/integration/risuai`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken }, body: '{}',
    })).json() as { url: string };
    const mcpUrl = risuInfo.url.replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${port}`);
    const mcpListRes = await origFetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const mcpListText = await mcpListRes.text();
    assert.equal(/api_key|llm_profile/i.test(mcpListText), false);
    await assert.rejects(() => runAutomation(studio, 'list_llm_profiles', {}), /허용되지 않습니다/);
    await assert.rejects(() => runAutomation(studio, 'run_llm_agent', {}), /허용되지 않습니다/);
    await assert.rejects(() => runAutomation(studio, 'run_studio_agent', { mode: 'single', projectId: 'any', instruction: 'test' }), /잠겨 있습니다/);

    // 6. Error messages echoing upstream API key are redacted
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      return new Response(`Invalid API key: ${secretKey}`, { status: 401 });
    }) as typeof fetch;

    const testRes = await origFetch(`${baseUrl}/api/llm/profiles/${profile.id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(testRes.status, 400);
    const errBody = await testRes.json() as { error: string };
    assert.equal(errBody.error.includes(secretKey), false);
    assert.ok(errBody.error.includes('[REDACTED]'));
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('OpenAI-compatible agent enforces ON/OFF modules, blocks unauthorized queue_generation, and applies character plan', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-openai-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    const ts = new Date().toISOString();
    store.put<GuideModule>('modules', {
      id: 'mod-on', name: '순애 모듈', description: '달달한 표정 가이드', content: 'Use warm_smile, gentle_gaze.', enabled: true, builtin: false, createdAt: ts, updatedAt: ts,
    });
    store.put<GuideModule>('modules', {
      id: 'mod-off', name: '비활성 비밀 모듈', description: '꺼짐', content: 'TOP_SECRET_OFF_MODULE', enabled: false, builtin: false, createdAt: ts, updatedAt: ts,
    });

    const project = studio.createProject({ name: '유나', sheet: '분홍 머리의 다정한 선배 캐릭터' });
    const plan = mechanicalPlan(studio.project(project.id), store.settings);

    const profile = store.addLlmProfile({
      name: 'OpenAI Fast', provider: 'openai-compatible', baseUrl: 'https://mock.openai.local/v1', model: 'gpt-fast', apiKey: 'sk-test-openai-1234',
    });

    let turn = 0;
    const toolMessagesSeen: Array<{ tool_call_id?: string; content?: string }> = [];
    let lastOpenAiBody: Record<string, unknown> = {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      turn++;
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; tool_call_id?: string; content?: string }>; tools?: Array<{ function: { name: string } }> } & Record<string, unknown>;
      lastOpenAiBody = reqBody;
      assert.equal(reqBody.tools?.some(t => t.function.name === 'queue_generation'), false);
      if (turn === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'read_module', arguments: JSON.stringify({ moduleId: 'mod-on' }) } },
                { id: 'c2', type: 'function', function: { name: 'read_module', arguments: JSON.stringify({ moduleId: 'mod-off' }) } },
                { id: 'c3', type: 'function', function: { name: 'queue_generation', arguments: JSON.stringify({ projectIds: [project.id] }) } },
                { id: 'c4', type: 'function', function: { name: 'apply_character_plan', arguments: JSON.stringify(plan) } },
              ],
            },
          }],
          usage: { prompt_tokens: 400, completion_tokens: 150, total_tokens: 550 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      for (const m of reqBody.messages) if (m.role === 'tool') toolMessagesSeen.push(m);
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '유나 캐릭터와 16개 감정 프리셋 설계를 완료했어요!' } }],
        usage: { prompt_tokens: 600, completion_tokens: 50, total_tokens: 650 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const startRes = await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'single', projectId: project.id, instruction: '시트를 읽고 설계해 줘.', serviceTier: 'flex', temperature: 0.7, reasoningEffort: 'high' }),
    });
    assert.equal(startRes.status, 201);
    const started = await startRes.json() as LlmRunState;
    const finished = await waitForRunDone(baseUrl, started.id);

    assert.equal(finished.status, 'completed');
    assert.equal(lastOpenAiBody.service_tier, 'flex');
    assert.equal(lastOpenAiBody.temperature, 0.7);
    assert.equal(lastOpenAiBody.reasoning_effort, 'high');
    assert.equal(finished.completedProjects, 1);
    assert.equal(finished.usage.totalTokens, 1200);
    assert.ok(finished.reply.includes('완료'));

    // Verify tool results sent back on turn 2
    assert.ok(toolMessagesSeen.find(m => m.tool_call_id === 'c1')?.content?.includes('warm_smile'));
    assert.equal(toolMessagesSeen.find(m => m.tool_call_id === 'c2')?.content?.includes('TOP_SECRET_OFF_MODULE'), false);
    assert.ok(toolMessagesSeen.find(m => m.tool_call_id === 'c2')?.content?.includes('비활성화'));
    assert.ok(toolMessagesSeen.find(m => m.tool_call_id === 'c3')?.content?.includes('허용하지 않았습니다'));

    // Verify plan actually persisted and rollback snapshot was created
    const updated = studio.project(project.id);
    assert.equal(updated.characterTags.length > 0, true);
    assert.ok(updated.design);
    assert.ok(studio.listProjectSnapshots(project.id).length >= 1);

    // When allowMcpAgentCall is enabled by user, MCP run_studio_agent delegates to the built-in agent
    studio.saveSettings({ allowMcpAgentCall: true });
    turn = 0;
    const mcpDelegated = await runAutomation(studio, 'run_studio_agent', {
      mode: 'single',
      projectId: project.id,
      instruction: 'MCP에서 내장 에이전트 호출 테스트',
    }, new LlmAgentManager({ retryDelaysMs: [5, 5] })) as { status: string; completedProjects: number; reply: string };
    assert.equal(mcpDelegated.status, 'completed');
    assert.equal(mcpDelegated.completedProjects, 1);
    assert.ok(mcpDelegated.reply.includes('완료'));
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Gemini and Anthropic adapters clean schemas, send header keys, and complete tool loops', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-providers-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const project = studio.createProject({ name: '하루', sheet: '파란 눈, 은발' });
    const plan = mechanicalPlan(studio.project(project.id), store.settings);

    const gemProfile = store.addLlmProfile({
      name: 'Gemini', provider: 'gemini', baseUrl: 'https://mock.gemini.local/v1beta', model: 'gemini-2.5-pro', apiKey: 'AIza-gem-secret-9999',
    });
    const antProfile = store.addLlmProfile({
      name: 'Claude', provider: 'anthropic', baseUrl: 'https://mock.anthropic.local/v1', model: 'claude-sonnet-4', apiKey: 'sk-ant-secret-8888',
    });

    let gemTurn = 0;
    let antTurn = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const headers = new Headers(init?.headers);
      const bodyStr = String(init?.body ?? '{}');

      if (url.includes('mock.gemini.local')) {
        // Key must be in header, never in URL query string
        assert.equal(url.includes('AIza-gem-secret-9999'), false);
        assert.equal(headers.get('x-goog-api-key'), 'AIza-gem-secret-9999');
        // Gemini schema must strip additionalProperties
        assert.equal(bodyStr.includes('additionalProperties'), false);
        gemTurn++;
        if (gemTurn === 1) {
          return new Response(JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'apply_character_plan', args: plan } }] } }],
            usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 120, totalTokenCount: 420 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini 설계 완료!' }] } }],
          usageMetadata: { promptTokenCount: 350, candidatesTokenCount: 30, totalTokenCount: 380 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url.includes('mock.anthropic.local')) {
        assert.equal(headers.get('x-api-key'), 'sk-ant-secret-8888');
        assert.equal(headers.get('anthropic-version'), '2023-06-01');
        antTurn++;
        if (antTurn === 1) {
          return new Response(JSON.stringify({
            content: [{ type: 'tool_use', id: 'tu_1', name: 'list_characters', input: {} }],
            usage: { input_tokens: 200, output_tokens: 40 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: 'Claude 확인 완료!' }],
          usage: { input_tokens: 240, output_tokens: 25 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const gemStart = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: gemProfile.id, mode: 'single', projectId: project.id, instruction: '설계해 줘' }),
    })).json() as LlmRunState;
    const gemDone = await waitForRunDone(baseUrl, gemStart.id);
    assert.equal(gemDone.status, 'completed');
    assert.equal(gemDone.usage.totalTokens, 800);
    assert.ok(gemDone.reply.includes('Gemini 설계 완료'));

    const antStart = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: antProfile.id, mode: 'single', projectId: project.id, instruction: '캐릭터 목록 확인해 줘' }),
    })).json() as LlmRunState;
    const antDone = await waitForRunDone(baseUrl, antStart.id);
    assert.equal(antDone.status, 'completed');
    assert.equal(antDone.usage.totalTokens, 505);
    assert.ok(antDone.reply.includes('Claude 확인 완료'));
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Sleep/wake auto-retries mid-turn network drops AND SQLite checkpoint resumes interrupted folder runs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-sleep-'));
  const key = randomBytes(32);
  let store = new Store(dir, key);
  let studio = new Studio(store, { startWorker: false });
  let app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5, 5], sleepDetectGapMs: 60_000 }) });
  let { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    let { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    const charA = studio.createProject({ name: '세라', sheet: '차분한 마법사' });
    const charB = studio.createProject({ name: '리나', sheet: '활발한 기사' });
    const profile = store.addLlmProfile({
      name: 'SleepSafe', provider: 'openai-compatible', baseUrl: 'https://mock.sleep.local/v1', model: 'gpt-sleep', apiKey: 'sk-sleep-1234',
    });

    // Part 1: Network drops twice (simulating lid close/wake) then recovers automatically on attempt 3
    let attempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      attempts++;
      if (attempts === 1) throw new TypeError('fetch failed');
      if (attempts === 2) return new Response('gateway timeout', { status: 504 });
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '절전 후 자동 복구 완료!' } }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const retryRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'single', projectId: charA.id, instruction: '자동 복구 테스트' }),
    })).json() as LlmRunState;
    const retryDone = await waitForRunDone(baseUrl, retryRun.id);
    assert.equal(retryDone.status, 'completed');
    assert.equal(attempts, 3);
    assert.ok(retryDone.steps.some(s => s.summary.includes('복구 중')));

    // Part 2: Persist a mid-batch 'running' run (charA done, charB remaining) and simulate server restart/hibernation
    const interruptedId = 'run-interrupted-test';
    store.saveLlmRun({
      id: interruptedId,
      mode: 'folder',
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'running',
      startedAt: new Date().toISOString(),
      instruction: '폴더 전체 설계',
      allowQueueGeneration: false,
      concurrency: 1,
      targetProjectIds: [charA.id, charB.id],
      completedProjectIds: [charA.id],
      failedProjectIds: [],
      resumable: false,
      totalProjects: 2,
      completedProjects: 1,
      failedProjects: 0,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      steps: [{ at: new Date().toISOString(), kind: 'info', projectId: charA.id, projectName: charA.name, summary: '세라 완료' }],
      reply: '[세라]\n완료',
    });

    // Restart server & reopen SQLite store
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    store = new Store(dir, key);
    studio = new Studio(store, { startWorker: false });
    app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
    ({ server, baseUrl } = await listenServer(app));
    ({ csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string });

    // On restart, interrupted run is marked 'interrupted' and resumable: true
    const afterRestart = await (await origFetch(`${baseUrl}/api/llm/runs/${interruptedId}`)).json() as LlmRunState;
    assert.equal(afterRestart.status, 'interrupted');
    assert.equal(afterRestart.resumable, true);
    assert.deepEqual(afterRestart.completedProjectIds, [charA.id]);

    // Resume should ONLY process charB (never re-run charA!)
    const processedNames: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const bodyStr = String(init?.body ?? '');
      if (bodyStr.includes('세라')) processedNames.push('세라');
      if (bodyStr.includes('리나')) processedNames.push('리나');
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '리나 이어서 완료!' } }],
        usage: { prompt_tokens: 110, completion_tokens: 25, total_tokens: 135 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const resumeRes = await origFetch(`${baseUrl}/api/llm/runs/${interruptedId}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(resumeRes.status, 200);
    const resumedDone = await waitForRunDone(baseUrl, interruptedId);
    assert.equal(resumedDone.status, 'completed');
    assert.equal(resumedDone.resumable, false);
    assert.equal(resumedDone.completedProjects, 2);
    assert.deepEqual(processedNames, ['리나']);
    assert.equal(resumedDone.usage.totalTokens, 255);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Background modes: white, transparent, custom user tags, and AI per-preset background', async () => {
  const { composePrompt } = await import('../src/server/studio.js');
  const { buildPayload } = await import('../src/server/novelai.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-bg-modes-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  try {
    const project = studio.createProject({ name: '배경테스트', sheet: '차분한 마법사' });

    // 1. Custom background mode appends exact user backgroundPrompt and blocks AI background override
    studio.saveSettings({ background: 'custom', backgroundPrompt: 'gradient background, night sky, stars' });
    const customPlan = mechanicalPlan(studio.project(project.id), store.settings);
    const badCustomPlan = structuredClone(customPlan);
    badCustomPlan.presets[0] = { ...badCustomPlan.presets[0]!, background: 'pink background' };
    assert.throws(() => studio.saveAgentPlan(badCustomPlan), /AI 지정/);

    const savedCustom = studio.saveAgentPlan(customPlan);
    const composedCustom = composePrompt(store.settings, savedCustom, savedCustom.presets[0]!);
    assert.ok(composedCustom.prompt.includes('gradient background, night sky, stars'));
    assert.equal(composedCustom.prompt.includes('white background'), false);
    const customPayload = await buildPayload({ settings: store.settings, prompt: composedCustom.prompt, negativePrompt: composedCustom.negativePrompt, seed: 1, references: [] });
    assert.ok(customPayload.input.includes('gradient background, night sky, stars'));

    // 2. AI background mode allows AI to pick per-preset background color/scene tags while still blocking style/quality
    studio.saveSettings({ background: 'ai' });
    const aiPlan = mechanicalPlan(studio.project(project.id), store.settings);
    aiPlan.presets[0] = { ...aiPlan.presets[0]!, background: 'pastel blue background, soft sunlight' };
    aiPlan.presets[1] = { ...aiPlan.presets[1]!, background: 'warm pink background, bokeh' };
    const savedAi = studio.saveAgentPlan(aiPlan);
    const composedAi0 = composePrompt(store.settings, savedAi, savedAi.presets[0]!);
    const composedAi1 = composePrompt(store.settings, savedAi, savedAi.presets[1]!);
    assert.ok(composedAi0.prompt.includes('pastel blue background, soft sunlight'));
    assert.ok(composedAi1.prompt.includes('warm pink background, bokeh'));
    assert.equal(composedAi0.prompt.includes('white background'), false);

    // AI still cannot sneak artist/style/quality into preset.background
    const badStyleBg = mechanicalPlan(studio.project(project.id), store.settings);
    badStyleBg.presets[0] = { ...badStyleBg.presets[0]!, background: 'masterpiece, watercolor style' };
    assert.throws(() => studio.saveAgentPlan(badStyleBg), /화풍·품질/);

    const aiPayload = await buildPayload({ settings: store.settings, prompt: composedAi0.prompt, negativePrompt: composedAi0.negativePrompt, seed: 2, references: [] });
    assert.ok(aiPayload.input.includes('pastel blue background, soft sunlight'));

    // 3. Existing presets with generated images are automatically backfilled with 'white background' on migration
    const projWithImg = studio.createProject({ name: '기존이미지캐릭', sheet: '기존 캐릭' });
    const rawProj = store.get<typeof projWithImg>('projects', projWithImg.id)!;
    rawProj.presets[0]!.resultAssetId = 'existing-asset-1';
    delete rawProj.presets[0]!.background;
    delete rawProj.presets[1]!.background;
    store.put('projects', rawProj);
    store.db.prepare("DELETE FROM meta WHERE key='migratedExistingImageBackgroundsV1'").run();
    store.close();

    const reopened = new Store(dir, key);
    try {
      const migrated = reopened.get<typeof projWithImg>('projects', projWithImg.id)!;
      assert.equal(migrated.presets[0]!.background, 'white background');
      assert.equal(migrated.presets[1]!.background, undefined);
    } finally {
      reopened.close();
    }
    return;
  } finally {
    try { store.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('A-to-Z chat mode prepends custom top system prompt, runs full Studio tools, continues multi-turn, and deletes runs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-chat-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    studio.saveSettings({ agentSystemPrompt: 'TOP_CUSTOM_DIRECTIVE: Always prioritize Nyoru rules.' });
    const profile = store.addLlmProfile({
      name: 'ChatGPT', provider: 'openai-compatible', baseUrl: 'https://mock.chat.local/v1', model: 'gpt-chat', apiKey: 'sk-chat-1234',
    });

    let callCount = 0;
    const seenSystems: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      callCount++;
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content?: string }> };
      seenSystems.push(body.messages[0]?.content ?? '');

      if (callCount === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'f1', type: 'function', function: { name: 'create_folder', arguments: JSON.stringify({ name: 'AtoZ 폴더' }) } }],
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (callCount === 2) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'AtoZ 폴더를 만들었어요!' } }],
          usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '후속 요청도 확인했어요!' } }],
        usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    // 1. Start A-to-Z chat run
    const started = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '새 폴더 만들어 줘' }),
    })).json() as LlmRunState;
    const firstDone = await waitForRunDone(baseUrl, started.id);
    assert.equal(firstDone.status, 'completed');
    assert.ok(seenSystems[0]?.startsWith('TOP_CUSTOM_DIRECTIVE: Always prioritize Nyoru rules.'));
    assert.ok(studio.listFolders().some(f => f.name === 'AtoZ 폴더'));
    assert.equal(firstDone.messages?.length, 2);

    // 2. Follow-up message continues the same conversation
    const followRes = await origFetch(`${baseUrl}/api/llm/runs/${started.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ message: '고마워, 다음 단계 진행해 줘' }),
    });
    assert.equal(followRes.status, 200);
    const secondDone = await waitForRunDone(baseUrl, started.id);
    assert.equal(secondDone.status, 'completed');
    assert.equal(secondDone.messages?.length, 4);
    assert.ok(secondDone.reply.includes('후속 요청'));

    // 3. Delete run removes it from memory and SQLite
    const delRes = await origFetch(`${baseUrl}/api/llm/runs/${started.id}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(delRes.status, 200);
    const listAfter = await (await origFetch(`${baseUrl}/api/llm/runs`)).json() as LlmRunState[];
    assert.equal(listAfter.some(r => r.id === started.id), false);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('validateLlmBaseUrlError blocks metadata, link-local, unspecified, credentials, and self-port loopback edge cases while allowing Ollama, LAN, and external HTTPS', () => {
  assert.ok(BLOCKED_LLM_METADATA_HOSTS.has('169.254.169.254'));
  assert.ok(BLOCKED_LLM_METADATA_HOSTS.has('fd00:ec2::254'));
  assert.ok(BLOCKED_LLM_METADATA_HOSTS.has('metadata.google.internal'));
  assert.ok(BLOCKED_LLM_METADATA_HOSTS.has('metadata.goog'));
  assert.ok(BLOCKED_LLM_METADATA_HOSTS.has('metadata.azure.com'));

  // Allowed external HTTPS, local Ollama / loopback on non-self port, and LAN private hosts
  const allowedUrls = [
    'https://api.openai.com/v1',
    'https://generativelanguage.googleapis.com/v1beta',
    'https://api.anthropic.com/v1',
    'http://127.0.0.1:11434/v1',
    'http://localhost:11434/v1',
    'http://ollama.localhost:11434/v1',
    'http://localhost.:11434/v1',
    'http://127.0.0.1.:11434/v1',
    'http://[::1]:11434/v1',
    'http://[::ffff:127.0.0.1]:11434/v1',
    'http://[::ffff:7f00:1]:11434/v1',
    'http://2130706433:11434/v1',
    'http://192.168.1.50:11434/v1',
    'http://10.0.0.25:8000/v1',
    'http://172.16.0.10:11434/v1',
  ];
  for (const url of allowedUrls) {
    assert.equal(validateLlmBaseUrlError(url, 3210), null, `Expected allowed URL: ${url}`);
  }

  // Blocked protocols and embedded credentials
  const invalidSchemeOrCreds = [
    'ftp://api.openai.com/v1',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not-a-url',
    'https://user:pass@api.openai.com/v1',
    'http://user@127.0.0.1:11434/v1',
    'http://:pass@127.0.0.1:11434/v1',
  ];
  for (const url of invalidSchemeOrCreds) {
    assert.ok(validateLlmBaseUrlError(url, 3210), `Expected blocked URL: ${url}`);
  }

  // Blocked unspecified addresses (IPv4, IPv6, IPv4-mapped IPv6, numeric/hex)
  const unspecifiedUrls = [
    'http://0.0.0.0/v1',
    'http://0.0.0.0:11434/v1',
    'http://0.0.0.1:11434/v1',
    'http://0/v1',
    'http://0x0/v1',
    'http://[::]/v1',
    'http://[::]:11434/v1',
    'http://[0:0:0:0:0:0:0:0]:11434/v1',
    'http://[::ffff:0.0.0.0]/v1',
    'http://[::ffff:0:0]/v1',
    'http://[::ffff:0.0.0.0]:11434/v1',
  ];
  for (const url of unspecifiedUrls) {
    assert.ok(validateLlmBaseUrlError(url, 3210), `Expected blocked unspecified URL: ${url}`);
  }

  // Blocked cloud metadata hosts (canonical, uppercase, trailing-dot, numeric/hex/octal, IPv6 IMDS prefix)
  const metadataUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.169.254./latest/meta-data/',
    'http://169.254.169.254../latest/meta-data/',
    'http://2852039166/latest/meta-data/',
    'http://0xa9fea9fe/latest/meta-data/',
    'http://0xa9fea9fe../latest/meta-data/',
    'http://0251.0376.0251.0376/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://METADATA.GOOGLE.INTERNAL../computeMetadata/v1/',
    'http://sub.metadata.google.internal/computeMetadata/v1/',
    'http://metadata.goog/',
    'http://metadata.goog./',
    'http://metadata.azure.com/metadata/instance',
    'http://metadata.azure.com./metadata/instance',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[fd00:ec2::1]/v1',
    'http://[fd00:0ec2::254]/latest/meta-data/',
  ];
  for (const url of metadataUrls) {
    assert.ok(validateLlmBaseUrlError(url, 3210), `Expected blocked metadata URL: ${url}`);
  }

  // Blocked IPv4 and IPv6 link-local ranges (including IPv4-mapped IPv6 forms)
  const linkLocalUrls = [
    'http://169.254.0.1/v1',
    'http://169.254.170.2/v2/credentials',
    'http://[::ffff:169.254.169.254]/v1',
    'http://[::ffff:a9fe:a9fe]/v1',
    'http://[::ffff:169.254.0.1]/v1',
    'http://[::ffff:a9fe:1]/v1',
    'http://[fe80::1]/v1',
    'http://[fe9f::1]/v1',
    'http://[febf:ffff::1]/v1',
  ];
  for (const url of linkLocalUrls) {
    assert.ok(validateLlmBaseUrlError(url, 3210), `Expected blocked link-local URL: ${url}`);
  }

  // Blocked loopback requests targeting Nyoru Studio's own server port (canonical, trailing-dot, numeric/hex/octal, IPv6, IPv4-mapped IPv6)
  const selfPortLoopbackUrls = [
    'http://127.0.0.1:3210/v1',
    'http://127.0.0.1.:3210/v1',
    'http://127.0.0.1..:3210/v1',
    'http://127.1:3210/v1',
    'http://127.42.0.1:3210/v1',
    'http://2130706433:3210/v1',
    'http://0x7f000001:3210/v1',
    'http://0x7f000001.:3210/v1',
    'http://0177.0.0.1:3210/v1',
    'http://0177.0.0.1..:3210/v1',
    'http://localhost:3210/v1',
    'http://localhost.:3210/v1',
    'http://LOCALHOST..:3210/v1',
    'http://app.localhost:3210/v1',
    'http://app.localhost.:3210/v1',
    'http://[::1]:3210/v1',
    'http://[::ffff:127.0.0.1]:3210/v1',
    'http://[::ffff:7f00:1]:3210/v1',
    'http://[::ffff:7f12:3456]:3210/v1',
  ];
  for (const url of selfPortLoopbackUrls) {
    assert.ok(validateLlmBaseUrlError(url, 3210), `Expected blocked self-port loopback URL: ${url}`);
  }

  // Custom NAI_STUDIO_PORT and implicit default port handling
  const prevPort = process.env.NAI_STUDIO_PORT;
  try {
    process.env.NAI_STUDIO_PORT = '4567';
    assert.ok(validateLlmBaseUrlError('http://localhost.:4567/v1'));
    assert.ok(validateLlmBaseUrlError('http://[::ffff:7f00:1]:4567/v1'));
    assert.equal(validateLlmBaseUrlError('http://127.0.0.1:3210/v1'), null);

    process.env.NAI_STUDIO_PORT = '80';
    assert.ok(validateLlmBaseUrlError('http://127.0.0.1/v1'));
    assert.ok(validateLlmBaseUrlError('http://localhost./v1'));
  } finally {
    if (prevPort === undefined) delete process.env.NAI_STUDIO_PORT;
    else process.env.NAI_STUDIO_PORT = prevPort;
  }
});

test('LLM profile routes, outbound requests, and redirect:error enforce SSRF protections end-to-end', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-ssrf-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { port: 3210, llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5], selfPort: 3210 }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  // Local HTTP server that responds with a 302 redirect to cloud metadata
  let redirectServerHits = 0;
  const redirectServer = createServer((_req, res) => {
    redirectServerHits++;
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  redirectServer.listen(0, '127.0.0.1');
  await once(redirectServer, 'listening');
  const redirectPort = (redirectServer.address() as AddressInfo).port;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    // 1. POST /api/llm/profiles rejects SSRF targets
    for (const badUrl of [
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://[::ffff:169.254.169.254]/v1',
      'http://[::ffff:a9fe:a9fe]/v1',
      'http://0x7f000001:3210/v1',
      'http://localhost.:3210/v1',
      'http://0.0.0.0:11434/v1',
      'https://user:pass@api.openai.com/v1',
    ]) {
      const res = await origFetch(`${baseUrl}/api/llm/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
        body: JSON.stringify({ name: 'Bad', provider: 'openai-compatible', baseUrl: badUrl, model: 'test', apiKey: '' }),
      });
      assert.equal(res.status, 400, `Expected 400 on POST for ${badUrl}`);
    }

    // 2. POST allows local Ollama preset & external HTTPS, and PATCH rejects unsafe updates
    const ollamaRes = await origFetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ name: 'Ollama', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b', apiKey: '' }),
    });
    assert.equal(ollamaRes.status, 201);
    const ollamaProfile = await ollamaRes.json() as LlmProfile;

    const badPatch = await origFetch(`${baseUrl}/api/llm/profiles/${ollamaProfile.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ baseUrl: 'http://[::ffff:7f00:1]:3210/v1' }),
    });
    assert.equal(badPatch.status, 400);

    // 3. Defense-in-depth: pre-existing unsafe profile in SQLite is still blocked before fetch on testProfile & startRun
    const persistedUnsafe = store.addLlmProfile({
      name: 'LegacyUnsafe',
      provider: 'openai-compatible',
      baseUrl: 'http://metadata.google.internal./v1',
      model: 'gpt-test',
      apiKey: 'sk-test-1234',
    });
    let outboundFetchCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      outboundFetchCalls++;
      return new Response('should not be reached', { status: 200 });
    }) as typeof fetch;

    const testUnsafe = await origFetch(`${baseUrl}/api/llm/profiles/${persistedUnsafe.id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(testUnsafe.status, 400);
    assert.equal(outboundFetchCalls, 0);

    const runUnsafe = await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: persistedUnsafe.id, mode: 'chat', instruction: 'hello' }),
    });
    assert.equal(runUnsafe.status, 400);
    assert.equal(outboundFetchCalls, 0);

    // 4. Outbound provider fetches set redirect: 'error' across all three providers
    const observedRedirects: Array<RequestRedirect | undefined> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      observedRedirects.push(init?.redirect);
      if (url.includes('mock-gem.example')) {
        return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] } }] }), { status: 200 });
      }
      if (url.includes('mock-ant.example')) {
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }), { status: 200 });
    }) as typeof fetch;

    const pOpenai = store.addLlmProfile({ name: 'O', provider: 'openai-compatible', baseUrl: 'https://mock-oai.example/v1', model: 'm', apiKey: '' });
    const pGem = store.addLlmProfile({ name: 'G', provider: 'gemini', baseUrl: 'https://mock-gem.example/v1beta', model: 'm', apiKey: '' });
    const pAnt = store.addLlmProfile({ name: 'A', provider: 'anthropic', baseUrl: 'https://mock-ant.example/v1', model: 'm', apiKey: '' });
    for (const p of [pOpenai, pGem, pAnt]) {
      const r = await origFetch(`${baseUrl}/api/llm/profiles/${p.id}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
        body: '{}',
      });
      assert.equal(r.status, 200);
    }
    assert.deepEqual(observedRedirects, ['error', 'error', 'error']);

    // 5. Real HTTP 302 redirect is rejected immediately (no redirect followed, no retries)
    globalThis.fetch = origFetch;
    const redirectProfile = store.addLlmProfile({
      name: 'RedirectTest',
      provider: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${redirectPort}/v1`,
      model: 'm',
      apiKey: '',
    });
    const redirectTestRes = await origFetch(`${baseUrl}/api/llm/profiles/${redirectProfile.id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(redirectTestRes.status, 400);
    const redirectErr = await redirectTestRes.json() as { error: string };
    assert.match(redirectErr.error, /리다이렉트/);
    assert.equal(redirectServerHits, 1);

    // Also verify run execution does not retry blocked redirects
    const redirectRunRes = await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: redirectProfile.id, mode: 'chat', instruction: 'test redirect' }),
    });
    assert.equal(redirectRunRes.status, 201);
    const redirectRun = await redirectRunRes.json() as LlmRunState;
    const redirectDone = await waitForRunDone(baseUrl, redirectRun.id);
    assert.equal(redirectDone.status, 'failed');
    assert.match(redirectDone.error ?? '', /리다이렉트/);
    assert.equal(redirectServerHits, 2);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => redirectServer.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('deleting a running LLM agent run does not resurrect it in SQLite after abort settles', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-del-race-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5] }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  let fetchStarted!: () => void;
  const startedPromise = new Promise<void>(resolve => { fetchStarted = resolve; });

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const profile = store.addLlmProfile({
      name: 'HangingMock',
      provider: 'openai-compatible',
      baseUrl: 'https://mock-hang.example/v1',
      model: 'gpt-mock',
      apiKey: 'sk-hang-1234',
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      fetchStarted();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          setTimeout(() => reject(new DOMException('Aborted', 'AbortError')), 20);
        }, { once: true });
      });
    }) as typeof fetch;

    const startRes = await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '긴 작업' }),
    });
    assert.equal(startRes.status, 201);
    const run = await startRes.json() as LlmRunState;
    await startedPromise;

    const delRes = await origFetch(`${baseUrl}/api/llm/runs/${run.id}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(delRes.status, 200);

    // Wait for aborted fetch + async finally block to settle
    await new Promise(resolve => setTimeout(resolve, 100));

    assert.equal(store.getLlmRun(run.id), undefined, 'deleted running run must never be re-persisted to SQLite');
    const getRes = await origFetch(`${baseUrl}/api/llm/runs/${run.id}`);
    assert.equal(getRes.status, 404);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('single/folder agent run fails and stays resumable on abnormal finishReason with empty reply', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-abnormal-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5] }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const char = studio.createProject({ name: '필터테스트', sheet: '차분한 기사' });
    const profile = store.addLlmProfile({
      name: 'FilterMock',
      provider: 'openai-compatible',
      baseUrl: 'https://mock-filter.example/v1',
      model: 'gpt-mock',
      apiKey: 'sk-filter-1234',
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'content_filter', message: { role: 'assistant', content: '' } }],
        usage: { prompt_tokens: 40, completion_tokens: 0, total_tokens: 40 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const startRes = await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'single', projectId: char.id, instruction: '설계해 줘' }),
    });
    assert.equal(startRes.status, 201);
    const started = await startRes.json() as LlmRunState;
    const done = await waitForRunDone(baseUrl, started.id);

    assert.equal(done.status, 'failed');
    assert.equal(done.completedProjects, 0);
    assert.equal(done.failedProjects, 1);
    assert.equal(done.resumable, true);
    assert.match(done.error ?? '', /content_filter/);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('resumeRun prunes deleted target projects so completed or empty runs do not stay permanently resumable', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-resume-del-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5] }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const pA = studio.createProject({ name: '캐릭터A', sheet: '시트A' });
    const pB = studio.createProject({ name: '캐릭터B', sheet: '시트B' });
    const pC = studio.createProject({ name: '캐릭터C', sheet: '시트C' });
    const profile = store.addLlmProfile({
      name: 'ResumeMock', provider: 'openai-compatible', baseUrl: 'https://mock-resume.example/v1', model: 'gpt-mock', apiKey: 'sk-res-1234',
    });

    // Case 1: 3 targets, A done, B deleted before resume, C still exists
    const runId1 = 'run-deleted-mid';
    store.saveLlmRun({
      id: runId1,
      mode: 'folder',
      title: '폴더 실행',
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'interrupted',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      instruction: '설계해 줘',
      allowQueueGeneration: false,
      concurrency: 1,
      targetProjectIds: [pA.id, pB.id, pC.id],
      completedProjectIds: [pA.id],
      failedProjectIds: [pB.id],
      resumable: true,
      totalProjects: 3,
      completedProjects: 1,
      failedProjects: 1,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      steps: [],
      reply: '[캐릭터A]\n완료',
    });
    studio.deleteProject(pB.id);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '캐릭터C 완료!' } }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const resumeRes1 = await origFetch(`${baseUrl}/api/llm/runs/${runId1}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(resumeRes1.status, 200);
    const done1 = await waitForRunDone(baseUrl, runId1);
    assert.equal(done1.status, 'completed');
    assert.equal(done1.resumable, false, 'run must not remain resumable because of a deleted target project');
    assert.equal(done1.totalProjects, 2);
    assert.equal(done1.completedProjects, 2);
    assert.deepEqual(done1.targetProjectIds, [pA.id, pC.id]);

    // Case 2: All remaining targets were deleted before resume -> clears resumable flag instead of staying stuck forever
    const pD = studio.createProject({ name: '캐릭터D', sheet: '시트D' });
    const runId2 = 'run-deleted-all-remaining';
    store.saveLlmRun({
      id: runId2,
      mode: 'folder',
      title: '폴더 실행 2',
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'interrupted',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      instruction: '설계해 줘',
      allowQueueGeneration: false,
      concurrency: 1,
      targetProjectIds: [pA.id, pD.id],
      completedProjectIds: [pA.id],
      failedProjectIds: [],
      resumable: true,
      totalProjects: 2,
      completedProjects: 1,
      failedProjects: 0,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      steps: [],
      reply: '[캐릭터A]\n완료',
    });
    studio.deleteProject(pD.id);

    const resumeRes2 = await origFetch(`${baseUrl}/api/llm/runs/${runId2}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(resumeRes2.status, 400);
    const afterEmpty = await (await origFetch(`${baseUrl}/api/llm/runs/${runId2}`)).json() as LlmRunState;
    const dbRun2 = store.getLlmRun(runId2)!;
    assert.equal(afterEmpty.resumable, false, 'empty remaining resume must clear stuck resumable flag');
    assert.equal(afterEmpty.totalProjects, 1);
    assert.equal(afterEmpty.status, 'completed');
    assert.equal(dbRun2.status, 'completed');
    assert.equal(afterEmpty.completedProjects, 1);
    assert.equal(afterEmpty.failedProjects, 0);
    assert.ok(dbRun2.completedAt);

    // Case 3: All remaining targets deleted with 0 completed from interrupted run -> transitions to terminal cancelled
    const pE = studio.createProject({ name: '캐릭터E', sheet: '시트E' });
    const runId3 = 'run-deleted-zero-completed';
    store.saveLlmRun({
      id: runId3,
      mode: 'folder',
      title: '폴더 실행 3',
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'interrupted',
      startedAt: new Date().toISOString(),
      instruction: '설계해 줘',
      allowQueueGeneration: false,
      concurrency: 1,
      targetProjectIds: [pE.id],
      completedProjectIds: [],
      failedProjectIds: [],
      resumable: true,
      totalProjects: 1,
      completedProjects: 0,
      failedProjects: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      steps: [],
      reply: '',
    });
    studio.deleteProject(pE.id);

    const resumeRes3 = await origFetch(`${baseUrl}/api/llm/runs/${runId3}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(resumeRes3.status, 400);
    const afterZero = await (await origFetch(`${baseUrl}/api/llm/runs/${runId3}`)).json() as LlmRunState;
    const dbRun3 = store.getLlmRun(runId3)!;
    assert.equal(afterZero.status, 'cancelled');
    assert.equal(dbRun3.status, 'cancelled');
    assert.equal(afterZero.resumable, false);
    assert.equal(afterZero.totalProjects, 0);
    assert.equal(afterZero.completedProjects, 0);
    assert.equal(afterZero.failedProjects, 0);
    assert.deepEqual(afterZero.targetProjectIds, []);
    assert.ok(afterZero.completedAt);
    assert.ok(dbRun3.completedAt);

    // Case 4: In-memory failed run whose only target was deleted before resume -> updates both in-memory & DB to cancelled and clears error
    const pF = studio.createProject({ name: '캐릭터F', sheet: '시트F' });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      return new Response(JSON.stringify({ error: { message: 'Bad Request' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const startResF = await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'single', projectId: pF.id, instruction: '설계해 줘' }),
    });
    assert.equal(startResF.status, 201);
    const startedF = await startResF.json() as LlmRunState;
    const failedF = await waitForRunDone(baseUrl, startedF.id);
    assert.equal(failedF.status, 'failed');
    assert.equal(failedF.resumable, true);
    assert.ok(failedF.error);

    studio.deleteProject(pF.id);
    const resumeRes4 = await origFetch(`${baseUrl}/api/llm/runs/${startedF.id}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(resumeRes4.status, 400);
    const afterFailedDeleted = await (await origFetch(`${baseUrl}/api/llm/runs/${startedF.id}`)).json() as LlmRunState;
    const dbRun4 = store.getLlmRun(startedF.id)!;
    assert.equal(afterFailedDeleted.status, 'cancelled');
    assert.equal(dbRun4.status, 'cancelled');
    assert.equal(afterFailedDeleted.resumable, false);
    assert.equal(afterFailedDeleted.totalProjects, 0);
    assert.equal(afterFailedDeleted.completedProjects, 0);
    assert.equal(afterFailedDeleted.failedProjects, 0);
    assert.equal(afterFailedDeleted.error, undefined);
    assert.equal(dbRun4.error, undefined);
    assert.ok(afterFailedDeleted.completedAt);
    assert.ok(dbRun4.completedAt);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('createApp with custom port blocks that port while allowing local LLM profiles on default port 3210', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-custom-port-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const prevPort = process.env.NAI_STUDIO_PORT;
  delete process.env.NAI_STUDIO_PORT;
  const app = createApp(studio, { port: 4567 });
  const { server, baseUrl } = await listenServer(app);

  try {
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    // Must block self port 4567
    const blockedSelf = await fetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ name: 'Self', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:4567/v1', model: 'm', apiKey: '' }),
    });
    assert.equal(blockedSelf.status, 400);

    // Must allow a local LLM proxy listening on 3210 when Studio itself is running on port 4567
    const allowed3210 = await fetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ name: 'Local3210', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:3210/v1', model: 'm', apiKey: '' }),
    });
    assert.equal(allowed3210.status, 201);
    const created = await allowed3210.json() as LlmProfile;

    // PATCH must also allow port 3210 and block self port 4567
    const patch3210 = await fetch(`${baseUrl}/api/llm/profiles/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ baseUrl: 'http://localhost:3210/v1' }),
    });
    assert.equal(patch3210.status, 200);

    const patchSelf = await fetch(`${baseUrl}/api/llm/profiles/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ baseUrl: 'http://localhost:4567/v1' }),
    });
    assert.equal(patchSelf.status, 400);
  } finally {
    if (prevPort === undefined) delete process.env.NAI_STUDIO_PORT;
    else process.env.NAI_STUDIO_PORT = prevPort;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
