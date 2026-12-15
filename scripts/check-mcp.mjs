/**
 * Built-artifact MCP smoke test: run `npm run build` then `node scripts/check-mcp.mjs`.
 * Uses an ephemeral loopback server, a temporary SQLite store and disabled worker.
 * It never reads user account data or calls a generation/subscription provider.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const builtMcp = path.join(root, 'dist', 'server', 'mcp.js');
try { await access(builtMcp); }
catch { throw new Error('MCP 빌드 파일이 없습니다. npm run build 후 이 스크립트를 실행하세요.'); }
const [{ createApp }, { Studio }, { Store }, { designSourceFingerprint, promptContextFingerprint }] = await Promise.all([
  import(pathToFileURL(path.join(root, 'dist', 'server', 'index.js')).href),
  import(pathToFileURL(path.join(root, 'dist', 'server', 'studio.js')).href),
  import(pathToFileURL(path.join(root, 'dist', 'server', 'store.js')).href),
  import(pathToFileURL(path.join(root, 'dist', 'server', 'design.js')).href),
]);
const temp = await mkdtemp(path.join(os.tmpdir(), 'nai-mcp-check-'));
let store, studio, server, client, transport;
let generationCalls = 0, subscriptionCalls = 0;
try {
  store = new Store(temp, Buffer.alloc(32, 51));
  studio = new Studio(store, {
    startWorker: false,
    generate: async () => { generationCalls++; throw new Error('Generation must never run in an MCP smoke test'); },
    subscription: async () => { subscriptionCalls++; throw new Error('Subscription must never run in an MCP smoke test'); },
  });
  studio.saveSettings({ stylePrompt: '  locked artist prefix,  ', qualityPrompt: '{{locked quality}}', framing: 'upper_body', background: 'white' });
  const locked = store.settings;
  server = createApp(studio).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [builtMcp],
    cwd: root,
    env: { NAI_STUDIO_URL: base, NAI_STUDIO_DATA_DIR: temp },
    stderr: 'pipe',
  });
  // Drain stderr so a failed child cannot block on its pipe; output never contains test secrets.
  transport.stderr?.on('data', () => {});
  client = new Client({ name: 'nai-studio-local-smoke-check', version: '0.1.0' });
  await client.connect(transport, { timeout: 15000 });

  async function call(name, args = {}) {
    return client.callTool({ name, arguments: args }, undefined, { timeout: 10000 });
  }
  async function success(name, args = {}) {
    const result = await call(name, args);
    assert.notEqual(result.isError, true, `${name}: ${JSON.stringify(result.content)}`);
    const text = result.content.find(item => item.type === 'text')?.text;
    assert.equal(typeof text, 'string', `${name} must return text JSON`);
    return JSON.parse(text);
  }
  async function rejected(name, args) {
    const result = await call(name, args);
    assert.equal(result.isError, true, `${name} must reject protected or invalid arguments`);
  }

  const toolList = await client.listTools({}, { timeout: 10000 });
  const expected = [
    'list_characters', 'read_character', 'create_character', 'apply_character_plan', 'delete_presets', 'set_preset_seed', 'update_style_prompts',
    'list_modules', 'read_module', 'run_studio_agent',
    'get_generation_settings', 'queue_generation', 'get_queue_status', 'pause_generation',
    'resume_generation', 'export_assets', 'import_character_files', 'get_design_brief', 'lookup_prompt_tags',
    'get_asset_for_edit', 'import_edited_asset',
    'list_folders', 'create_folder', 'move_characters',
  ];
  assert.deepEqual(toolList.tools.map(tool => tool.name).sort(), expected.sort());
  assert.ok(!JSON.stringify(toolList.tools).includes('"$ref"'), 'STDIO must expose fully inlined schemas too');
  assert.equal(toolList.tools.find(tool => tool.name === 'list_characters').inputSchema.properties.folderId.type, 'string');
  assert.equal(client.getServerVersion()?.name, 'nai-studio');
  const tagEvidence = await success('lookup_prompt_tags', { tags: ['brown eyes', 'v'] });
  assert.equal(tagEvidence.results[0].status, 'novelai-documented');
  assert.equal(tagEvidence.results[1].canonicalNAI, 'peace sign');
  assert.deepEqual(await success('list_characters'), []);
  assert.deepEqual(await success('list_folders'), []);
  const folder = await success('create_folder', { name: 'MCP 첫 번째 봇' });
  const otherFolder = await success('create_folder', { name: 'MCP 두 번째 봇' });
  assert.equal((await success('list_folders')).length, 2);
  await rejected('create_folder', { name: ' MCP 첫 번째 봇 ' });
  assert.deepEqual(await success('list_characters', { folderId: folder.id }), []);
  assert.deepEqual((await success('get_generation_settings')).settings, locked);

  const project = await success('create_character', {
    name: 'MCP 임시 캐릭터', exportName: 'MCP Sample', sheet: '분홍 머리와 고양이 귀. 밝고 호기심이 많은 캐릭터.', folderId: folder.id,
  });
  assert.equal(project.presets.length, 16);
  assert.equal(project.folderId, folder.id);
  assert.equal((await success('list_characters', { folderId: folder.id }))[0].id, project.id);
  assert.deepEqual(await success('list_characters', { folderId: otherFolder.id }), []);
  assert.deepEqual(await success('list_characters', { folderId: null }), []);
  assert.deepEqual(await success('list_characters', { folderId: 'unfiled' }), []);
  assert.ok(project.presets.every(preset=>preset.prompt===''), 'new slots are not completed character expressions');
  assert.equal((await success('read_character', { projectId: project.id })).sheet, project.sheet);
  assert.equal((await success('list_characters'))[0].id, project.id);
  await rejected('queue_generation',{projectIds:[project.id]});
  assert.equal(store.list('jobs').length,0);
  const brief=await success('get_design_brief',{projectId:project.id});
  assert.equal(brief.sourceRevision,project.revision);
  assert.equal(brief.sourceFingerprint,designSourceFingerprint(project));
  assert.equal(brief.targetModel,locked.model);
  assert.equal(brief.promptContextFingerprint,promptContextFingerprint(locked));
  const plan = {
    projectId: project.id, sourceRevision:brief.sourceRevision,sourceFingerprint:brief.sourceFingerprint,
    targetModel:brief.targetModel,promptContextFingerprint:brief.promptContextFingerprint,
    design:{
      concept:'MCP 프로토콜 검증용 성인 캐릭터',sourceFacts:[project.sheet],
      inferences:[{decision:'검은 재킷을 고정한다.',reason:'입력에 없는 의상을 고정하는 데이터 흐름 검증.'}],
      identity:{
        body:{description:'작은 체구의 성인 여성',tags:'1girl, adult, petite'},
        face:{description:'둥근 얼굴과 작은 코',tags:'round face, small nose'},
        hair:{description:'분홍색 짧은 단발머리',tags:'pink hair, short hair, bob cut'},
        eyes:{description:'갈색 눈동자',tags:'brown eyes'},
        skin:{description:'옅은 피부',tags:'pale skin'},
        outfit:{description:'검은 재킷과 흰 셔츠',tags:'black jacket, white shirt'},
        accessories:{description:'고양이 귀',tags:'cat ears'},
      },
      personality:{disposition:'밝고 호기심이 많다.',socialBehavior:'먼저 다가간다.',emotionalTension:'호기심 때문에 경계가 느슨해진다.',expressionHabits:['눈을 크게 뜨며 시선을 맞춘다.']},
    },
    // Deliberately repeated protocol fixture, not evidence of creative quality.
    presets:project.presets.map(preset=>({key:preset.key,label:preset.label,prompt:'smile, looking at viewer',interpretation:`${preset.label} 표현을 저장하는 테스트용 설명.`})),
  };
  await rejected('apply_character_plan', { ...plan, presets: [] });
  await rejected('apply_character_plan', { ...plan, design: undefined });
  assert.equal(studio.project(project.id).characterTags, '');
  const planned = await success('apply_character_plan', plan);
  assert.match(planned.characterTags,/pink hair, short hair, bob cut/);
  assert.match(planned.characterTags,/black jacket, white shirt/);
  assert.equal(planned.presets.find(preset => preset.key === 'happy').prompt, 'smile, looking at viewer');

  const beforeInvalid = studio.project(project.id);
  const currentPlan={...plan,sourceRevision:beforeInvalid.revision,sourceFingerprint:designSourceFingerprint(beforeInvalid)};
  await rejected('apply_character_plan', { ...currentPlan, stylePrompt: 'unauthorized style override' });
  await rejected('apply_character_plan', { ...currentPlan, settings: { framing: 'full_body' } });
  await rejected('apply_character_plan', { ...currentPlan, presets: currentPlan.presets.map((preset,index)=>index===0?{...preset,prompt:'watercolor, full body'}:preset) });
  await rejected('create_character', { name: 'invalid extra settings', qualityPrompt: 'quality override' });
  await rejected('create_character', { name: 'invalid character tags', characterTags: 'transparent background' });
  await rejected('get_generation_settings', { settings: { stylePrompt: 'override' } });
  assert.deepEqual(studio.project(project.id), beforeInvalid, 'rejected calls must not mutate the project');
  assert.deepEqual(store.settings, locked);

  const importPath = path.join(temp, 'second-sheet.md');
  await writeFile(importPath, '# 두 번째 임시 캐릭터\n초록 머리와 차분한 표정.');
  const imported = await success('import_character_files', { paths: [importPath], folderId: otherFolder.id });
  assert.equal(imported[0].projects.length, 1);
  assert.equal(imported[0].projects[0].folderId, otherFolder.id);
  assert.equal((await success('list_characters')).length, 2);
  assert.equal((await success('list_characters', { folderId: otherFolder.id })).length, 1);
  const contentBeforeMove = studio.project(project.id);
  const moved = await success('move_characters', { projectIds: [project.id], folderId: otherFolder.id });
  assert.equal(moved.count, 1);
  assert.equal(studio.project(project.id).revision, contentBeforeMove.revision);
  assert.deepEqual(studio.project(project.id).presets, contentBeforeMove.presets);
  assert.equal((await success('list_characters', { folderId: otherFolder.id })).length, 2);
  assert.deepEqual(await success('list_characters', { folderId: folder.id }), []);
  await success('move_characters', { projectIds: [project.id], folderId: folder.id });
  await rejected('import_character_files', { paths: ['relative-sheet.md'] });
  await rejected('export_assets', { projectIds: [project.id] });
  assert.equal(store.list('jobs').length, 0, 'import and export do not start generation');

  await success('pause_generation');
  assert.equal((await success('get_queue_status')).paused, true);
  await success('resume_generation');
  assert.equal((await success('get_queue_status')).paused, false);
  const happy = studio.project(project.id).presets.find(preset => preset.key === 'happy');
  const queued = await success('queue_generation', { projectIds: [project.id], presetIds: [happy.id] });
  assert.equal(queued.queued, 1);
  const status = await success('get_queue_status');
  assert.equal(status.jobs.length, 1);
  assert.equal(status.jobs[0].status, 'queued');
  assert.deepEqual(store.list('jobs')[0].settings, locked);
  await success('pause_generation');
  assert.equal(generationCalls, 0);
  assert.equal(subscriptionCalls, 0);

  // The bridge must return image content, not just an asset URL that a model cannot inspect.
  const originalImage = await sharp({ create: { width: 12, height: 16, channels: 4, background: '#ff9dc8' } }).png().toBuffer();
  const repairedImage = await sharp({ create: { width: 12, height: 16, channels: 4, background: '#704455' } }).png().toBuffer();
  const source = await studio.saveAsset(project.id, happy.id, originalImage, 'imported', 'original.png');
  const inspection = await call('get_asset_for_edit', { assetId: source.id });
  assert.notEqual(inspection.isError, true);
  const preview = inspection.content.find(item => item.type === 'image');
  assert.ok(preview, 'get_asset_for_edit must expose an MCP image content block');
  assert.equal(preview.mimeType, 'image/webp');
  assert.equal((await sharp(Buffer.from(preview.data, 'base64')).metadata()).width, 12);
  const editContext = JSON.parse(inspection.content.find(item => item.type === 'text').text);
  assert.equal(editContext.assetId, source.id);
  assert.equal(editContext.preview, undefined, 'do not duplicate image bytes inside text context');
  assert.deepEqual(await readFile(editContext.sourcePath), originalImage);
  assert.deepEqual(editContext.lockedSettings, locked);
  const repairedPath = path.join(temp, 'codex-repaired.png');
  await writeFile(repairedPath, repairedImage);
  const repair = await success('import_edited_asset', { sourceAssetId: source.id, contextToken: editContext.contextToken, imagePath: repairedPath, summary: 'Protocol fixture edit, not AI quality evidence.' });
  assert.equal(repair.adopted, true);
  assert.equal(repair.asset.kind, 'edited');
  assert.equal(studio.project(project.id).presets.find(preset => preset.id === happy.id).resultAssetId, repair.asset.id);
  assert.deepEqual(await readFile(studio.assetPath(source.id)), originalImage);
  assert.deepEqual(await readFile(studio.assetPath(repair.asset.id)), repairedImage);
  await rejected('import_edited_asset', { sourceAssetId: source.id, contextToken: editContext.contextToken, imagePath: 'relative.png', summary: 'invalid path' });
  assert.deepEqual(store.settings, locked);
  assert.equal(generationCalls, 0); assert.equal(subscriptionCalls, 0);

  await client.close();
  client = undefined;
  assert.equal((await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) })).status, 200, 'closing MCP leaves the independent local server alive');
  console.log(`MCP smoke check passed: ${expected.length} tools, real STDIO, folder creation/filtering/moves/import scope, model-specific design brief, full-plan requirement, protected settings, image edit handoff and preserved originals, imports, queue, disconnect; 0 provider calls. Creative quality requires human assessment.`);
} finally {
  await client?.close().catch(() => {});
  await transport?.close().catch(() => {});
  if (server) await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  await studio?.close();
  store?.close();
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('nai-mcp-check-'));
  await rm(temp, { recursive: true, force: true });
}
