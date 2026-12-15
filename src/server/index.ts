import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z, ZodError } from 'zod';
import { Store } from './store.js';
import { Studio, StudioError } from './studio.js';
import { EMOTIONS, type Job, type Asset, type Project, type StylePreset, type GuideModule } from '../shared/types.js';
import { name, settingsSchema, batchSchema, exportSchema, projectCreateSchema, agentPlanSchema, mcpRunAgentSchema, validateAgentTags, folderIdSchema, folderListSchema, importCharacterFilesSchema } from './validation.js';
import { buildDesignBrief, DEFAULT_GUIDE_MODULES } from './design-workflow.js';
import { designStatus } from './design.js';
import { lookupPromptTags, tagLookupSchema } from './tag-lookup.js';
import { inspectPromptPlan } from './prompt-policy.js';
import { getAssetForEdit, importEditedAsset } from './codex-repair.js';
import { createHttpMcp } from './http-mcp.js';
import { checkGithubUpdate, applyGithubUpdate } from './updater.js';
import { LlmAgentManager, llmProfileCreateSchema, llmProfilePatchSchema, validateLlmBaseUrlError } from './llm-agent.js';
import { parseRisuPresetFile, renderRisuPresetPrompt } from './risup.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const HOST = process.env.NAI_STUDIO_HOST?.trim() || '127.0.0.1';
export const PORT = Number(process.env.NAI_STUDIO_PORT ?? 3210);
export const DATA_DIR = process.env.NAI_STUDIO_DATA_DIR ?? path.join(ROOT, 'data');
const PKG_VERSION = (() => { try { return (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version?: string }).version ?? '0.3.3'; } catch { return '0.3.3'; } })();
const uuid = /^[a-f0-9-]{36}$/i;
function sameSecret(a: string, b: string) { const aa=Buffer.from(a),bb=Buffer.from(b);return aa.length===bb.length&&timingSafeEqual(aa,bb); }
export function integrationInfo(port = PORT) {
  const script=path.join(ROOT,'dist','server','mcp.js');
  return { name:'nai-studio',url:`http://127.0.0.1:${port}`,command:process.execPath,args:[script],
    codexConfig:`[mcp_servers.nai-studio]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\nstartup_timeout_sec = 30\ntool_timeout_sec = 120\n`,
    antigravityConfig:JSON.stringify({mcpServers:{'nai-studio':{command:process.execPath,args:[script]}}},null,2),
    instructions:'V4.5는 NAI/Danbooru 태그 전용, V5는 태그와 별도 자연어 문장으로 작성합니다. 불확실한 태그는 lookup_prompt_tags에서 뜻과 별칭을 확인합니다. 디자인은 연결한 Codex·RisuAI·Antigravity의 AI가 담당합니다. get_design_brief로 시트 전체를 읽고 외형·의상·성격의 구체적인 디자인과 모든 활성 감정의 개별 프롬프트·개별 구도(framing)·개별 해상도(width/height)를 작성한 뒤 생성합니다. 짧은 설명도 구체적인 디자인으로 발전시키며, 눈매·눈동자·눈 크기를 가장 중요한 식별 특징으로 설계합니다. 고정된 눈 구조와 감정별 시선·눈뜸은 구분합니다. AI는 화풍 수정이 허용되지 않은 경우 사용자 화풍·품질 설정을 수정할 수 없습니다. Gemini Canvas 직접 연결은 제공하지 않습니다.',
    examplePrompt:'현재 모델에 맞춰 V4.5는 태그만, V5는 태그와 별도 naturalLanguage 문장으로 작성해. 태그와 설명 문장을 섞지 말고 불확실한 단어는 lookup_prompt_tags로 확인해. Nyoru Studio의 캐릭터마다 get_design_brief로 시트 전체를 읽고, 짧은 설명도 구체적인 헤어·눈·얼굴·의상·식별 디테일로 발전시켜 줘. 눈을 가장 중요한 식별 특징으로 다루고, 눈동자 색뿐 아니라 눈 크기·비율·눈매·눈꺼풀선과 홍채·동공의 핵심 특징을 이 캐릭터에 맞게 구체적으로 정해 줘. 고정된 눈 구조를 유지하면서 시선·눈뜸·눈썹은 감정마다 설계하고, 각 프리셋의 구도(framing)와 크기(width/height)도 장면에 맞게 개별 지정해 줘. 명시된 사실과 네가 추론한 디자인을 구분하고, 감정 키는 유지하면서 모든 활성 감정의 해석과 표정·행동 프롬프트를 그 캐릭터 성격에 맞게 새로 설계해. targetModel/promptContextFingerprint/sourceRevision/sourceFingerprint와 완전한 design을 포함해 apply_character_plan으로 저장한 뒤 비어 있는 활성 프리셋을 한 장씩 순차 생성해. 주인님의 화풍·품질을 유지하고, 자동 검수·후보 선별·기존 이미지 재생성은 하지 마.' };
}

export function createApp(studio: Studio, options: { port?: number; automationToken?: string; shutdown?: () => void; llmAgent?: LlmAgentManager } = {}) {
  const app=express(),csrf=randomBytes(32).toString('hex');
  const tokenPath=path.join(studio.store.dataDir,'mcp-token');
  const automationToken=options.automationToken??(existsSync(tokenPath)?readFileSync(tokenPath,'utf8').trim():randomBytes(32).toString('hex'));
  if(!options.automationToken&&!existsSync(tokenPath))writeFileSync(tokenPath,automationToken,{mode:0o600,flag:'wx'});
  const llmAgent=options.llmAgent??new LlmAgentManager({selfPort:options.port});
  const httpMcp=createHttpMcp(studio.store.dataDir,(tool,args)=>runAutomation(studio,tool,args,llmAgent));
  app.disable('x-powered-by');
  app.use((req,res,next)=>{
    const host=/^(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?$/i.exec(req.headers.host??'');
    if(!host||(host[2]&&(Number(host[2])<1||Number(host[2])>65535)))return res.status(403).json({error:'로컬 PC에서만 접근할 수 있습니다.'});
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    if(req.path.startsWith('/api/'))res.setHeader('Cache-Control','no-store');
    next();
  });
  // Only the authenticated MCP URL accepts RisuAI origins. Browser APIs retain their existing origin and CSRF checks.
  app.use('/mcp',httpMcp.router);
  app.use((req,res,next)=>{
    const origin=req.get('origin');
    if(origin){try{const u=new URL(origin);if(!['127.0.0.1','localhost'].includes(u.hostname)||!['http:','https:'].includes(u.protocol))return res.status(403).json({error:'허용되지 않은 요청 출처입니다.'});}catch{return res.status(403).json({error:'올바르지 않은 요청 출처입니다.'});}}
    next();
  });
  app.use(express.json({limit:'12mb'}));
  app.get('/api/health',(_req,res)=>res.json({ok:true,name:'Nyoru Studio',version:PKG_VERSION}));
  app.get('/api/session',(_req,res)=>res.json({csrfToken:csrf}));
  app.use('/api',(req,res,next)=>{if(['GET','HEAD','OPTIONS'].includes(req.method))return next();if(!sameSecret(req.get('x-studio-csrf')??'',csrf))return res.status(403).json({error:'화면 연결이 만료되었습니다. 새로고침해 주세요.'});next();});
  app.get('/api/state',(req,res)=>{
    const ver=String(studio.store.stateVersion);
    res.setHeader('X-Studio-State-Version',ver);
    if(req.query.since!==undefined&&String(req.query.since)===ver)return res.status(204).end();
    res.type('application/json').send(studio.store.serializedState());
  });
  app.post('/api/shutdown',(_req,res)=>{if(!options.shutdown)throw new StudioError('이 서버에서는 종료 명령을 사용할 수 없습니다.',503);res.json({ok:true});setTimeout(options.shutdown,150).unref();});
  app.get('/api/integration',(_req,res)=>res.json(integrationInfo(options.port)));
  app.post('/api/integration/risuai',(req,res)=>res.json(httpMcp.integration(req.socket.localPort??options.port??PORT)));
  app.get('/api/folders',(_req,res)=>res.json(studio.listFolders()));
  app.post('/api/folders',(req,res)=>res.status(201).json(studio.createFolder(req.body)));
  app.patch('/api/folders/:id',(req,res)=>res.json(studio.updateFolder(String(req.params.id),req.body)));
  app.post('/api/folders/:id/style',(req,res)=>{const fid=String(req.params.id);res.json(studio.applyFolderStyle(fid==='unfiled'?null:fid,req.body));});
  app.get('/api/folders/:id/snapshots',(req,res)=>{const fid=String(req.params.id);res.json(studio.listFolderRollbackSummary(fid==='unfiled'?null:fid));});
  app.post('/api/folders/:id/snapshots',(req,res)=>{const fid=String(req.params.id);res.status(201).json(studio.createFolderCheckpoint(fid==='unfiled'?null:fid,req.body));});
  app.post('/api/folders/:id/rollback',(req,res)=>{const fid=String(req.params.id);res.json(studio.rollbackFolder(fid==='unfiled'?null:fid,req.body));});
  app.delete('/api/folders/:id',(req,res)=>res.json(studio.deleteFolder(String(req.params.id),req.query.deleteProjects==='1')));
  app.post('/api/projects/move',(req,res)=>res.json(studio.moveProjects(req.body)));
  app.get('/api/projects/:id',(req,res)=>res.json(studio.project(String(req.params.id))));
  app.get('/api/projects/:id/design-brief',(req,res)=>{const proj=studio.project(String(req.params.id));const st=studio.resolveProjectStyle(proj);res.json(buildDesignBrief(proj,studio.resolveProjectSettings(proj),studio.store.list<GuideModule>('modules'),st?{id:st.id,name:st.name}:null));});
  app.get('/api/projects/:id/snapshots',(req,res)=>res.json(studio.listProjectSnapshots(String(req.params.id))));
  app.post('/api/projects/:id/snapshots',(req,res)=>res.status(201).json(studio.createProjectCheckpoint(String(req.params.id),req.body)));
  app.post('/api/projects/:id/rollback',(req,res)=>res.json(studio.rollbackProject(String(req.params.id),req.body)));
  app.post('/api/projects',(req,res)=>res.status(201).json(studio.createProject(req.body)));
  app.patch('/api/projects/:id',(req,res)=>res.json(studio.updateProject(String(req.params.id),req.body)));
  app.post('/api/projects/:id/references/from-assets',async(req,res)=>res.status(201).json(await studio.addReferencesFromAssets(String(req.params.id),req.body)));
  app.delete('/api/projects/:id',(req,res)=>{studio.deleteProject(String(req.params.id));res.json({ok:true});});
  app.post('/api/projects/:id/presets',(req,res)=>res.status(201).json(studio.addPreset(String(req.params.id),req.body)));
  app.post('/api/projects/:id/presets/delete',(req,res)=>{const spec=z.object({all:z.boolean().optional(),presetIds:z.array(name).min(1).max(1000).optional()}).strict().refine(v=>v.all===true||(v.presetIds&&v.presetIds.length>0),'삭제할 프리셋을 지정하세요.').parse(req.body);res.json(studio.deletePresets(String(req.params.id),spec));});
  app.patch('/api/projects/:id/presets/:presetId',(req,res)=>res.json(studio.updatePreset(String(req.params.id),String(req.params.presetId),req.body)));
  app.delete('/api/projects/:id/presets/:presetId',(req,res)=>{studio.deletePreset(String(req.params.id),String(req.params.presetId));res.json({ok:true});});
  app.post('/api/generate',(req,res)=>res.json(studio.enqueue(req.body)));
  app.post('/api/queue/pause',(_req,res)=>res.json(studio.pause()));
  app.post('/api/queue/resume',(_req,res)=>res.json(studio.resume()));
  app.post('/api/queue/clear',(req,res)=>{const spec=z.object({scope:z.enum(['all','active','history','project','folder']),projectId:name.optional(),folderId:folderIdSchema.optional()}).strict().parse(req.body);res.json(studio.clearJobs(spec));});
  app.post('/api/queue/:id/cancel',(req,res)=>res.json(studio.cancelJob(String(req.params.id))));
  app.delete('/api/queue/:id',(req,res)=>res.json(studio.deleteJob(String(req.params.id))));
  app.post('/api/queue/:id/retry',(req,res)=>res.json(studio.retryJob(String(req.params.id))));
  app.post('/api/settings',(req,res)=>res.json(studio.saveSettings(req.body)));
  app.get('/api/update-check',async(req,res)=>res.json(await checkGithubUpdate(ROOT,studio.store.settings.githubRepo,req.query.force==='1')));
  app.post('/api/update-apply',async(_req,res)=>res.json(await applyGithubUpdate(ROOT,studio.store.settings.githubRepo)));
  app.post('/api/styles/:id/apply',(req,res)=>res.json(studio.applyStyle(String(req.params.id))));
  const styleGenerationSchema=settingsSchema.omit({stylePrompt:true,qualityPrompt:true,suffixPrompt:true,negativePrompt:true}).partial();
  app.post('/api/styles',(req,res)=>{const spec=z.object({name,stylePrompt:z.string(),qualityPrompt:z.string(),suffixPrompt:z.string(),negativePrompt:z.string(),generation:styleGenerationSchema.optional()}).strict().parse(req.body);res.json(studio.store.put('styles',{...spec,id:randomBytes(16).toString('hex')}));});
  app.delete('/api/styles/:id',(req,res)=>{studio.store.remove('styles',String(req.params.id));res.json({ok:true});});
  app.post('/api/modules',(req,res)=>{const spec=z.object({name,description:z.string().max(1000).optional(),content:z.string().max(100000),enabled:z.boolean().optional()}).strict().parse(req.body);const ts=new Date().toISOString();res.status(201).json(studio.store.put<GuideModule>('modules',{id:randomBytes(16).toString('hex'),name:spec.name,description:spec.description?.trim()??'',content:spec.content,enabled:spec.enabled??true,builtin:false,createdAt:ts,updatedAt:ts}));});
  app.patch('/api/modules/:id',(req,res)=>{const modId=String(req.params.id);const existing=studio.store.get<GuideModule>('modules',modId);if(!existing)throw new StudioError('모듈을 찾을 수 없습니다.',404);const patch=z.object({name:name.optional(),description:z.string().max(1000).optional(),content:z.string().max(100000).optional(),enabled:z.boolean().optional()}).strict().parse(req.body);res.json(studio.store.put<GuideModule>('modules',{...existing,...patch,id:existing.id,builtin:existing.builtin,updatedAt:new Date().toISOString()}));});
  app.post('/api/modules/:id/reset',(req,res)=>{const modId=String(req.params.id);const def=DEFAULT_GUIDE_MODULES.find(m=>m.id===modId);if(!def)throw new StudioError('기본값으로 복원할 수 있는 내장 모듈이 아닙니다.',400);const existing=studio.store.get<GuideModule>('modules',modId);const ts=new Date().toISOString();res.json(studio.store.put<GuideModule>('modules',{...def,createdAt:existing?.createdAt??ts,updatedAt:ts}));});
  app.delete('/api/modules/:id',(req,res)=>{const modId=String(req.params.id);const existing=studio.store.get<GuideModule>('modules',modId);if(!existing)throw new StudioError('모듈을 찾을 수 없습니다.',404);if(existing.builtin)throw new StudioError('내장 모듈은 삭제할 수 없습니다. 대신 비활성화하거나 내용을 수정해 주세요.',400);studio.store.remove('modules',modId);res.json({ok:true});});
  app.post('/api/accounts',(req,res)=>{const data=z.object({name,token:z.string().trim().min(8).max(4096)}).strict().parse(req.body);res.status(201).json(studio.store.addAccount(data.name,data.token));});
  app.patch('/api/accounts/:id',(req,res)=>{const data=z.object({name:name.optional(),enabled:z.boolean().optional(),priority:z.number().int().min(0).max(999).optional()}).strict().parse(req.body);studio.store.updateAccount(String(req.params.id),data);res.json(studio.store.accounts().find(a=>a.id===req.params.id));});
  app.delete('/api/accounts/:id',(req,res)=>{const accountId=String(req.params.id);if(studio.store.list<Job>('jobs').some(j=>j.status==='running'&&j.accountId===accountId))throw new StudioError('이 계정의 생성이 끝난 뒤 삭제해 주세요.');studio.store.remove('accounts',accountId);if(studio.store.meta('activeAccountId')===accountId)studio.store.setMeta('activeAccountId',studio.store.accounts().find(a=>a.enabled)?.id??null);res.json({ok:true});});
  app.post('/api/accounts/:id/check',async(req,res)=>res.json(await studio.checkAccount(String(req.params.id))));
  app.post('/api/accounts/:id/activate',(req,res)=>{const a=studio.store.accounts().find(a=>a.id===req.params.id);if(!a)throw new StudioError('계정을 찾을 수 없습니다.',404);studio.store.setMeta('activeAccountId',a.id);res.json(a);});
  // Browser-only built-in Direct API AI Agent endpoints (strictly isolated from external MCP & /automation).
  app.get('/api/llm/profiles',(_req,res)=>res.json(studio.store.listLlmProfiles()));
  app.post('/api/llm/profiles',(req,res)=>{const spec=llmProfileCreateSchema.parse(req.body);if(options.port!==undefined){const err=validateLlmBaseUrlError(spec.baseUrl,options.port);if(err)throw new StudioError(err,400);}res.status(201).json(studio.store.addLlmProfile(spec));});
  app.patch('/api/llm/profiles/:id',(req,res)=>{const patch=llmProfilePatchSchema.parse(req.body);if(options.port!==undefined&&patch.baseUrl!==undefined){const err=validateLlmBaseUrlError(patch.baseUrl,options.port);if(err)throw new StudioError(err,400);}res.json(studio.store.updateLlmProfile(String(req.params.id),patch));});
  app.delete('/api/llm/profiles/:id',(req,res)=>{studio.store.deleteLlmProfile(String(req.params.id));res.json({ok:true});});
  app.post('/api/llm/profiles/:id/test',async(req,res)=>res.json(await llmAgent.testProfile(studio,String(req.params.id))));
  app.get('/api/llm/runs',(_req,res)=>res.json(llmAgent.listRuns(studio)));
  app.delete('/api/llm/runs',(_req,res)=>res.json(llmAgent.clearRuns(studio)));
  app.post('/api/llm/runs',(req,res)=>res.status(201).json(llmAgent.startRun(studio,req.body)));
  app.get('/api/llm/runs/:id',(req,res)=>res.json(llmAgent.getRun(studio,String(req.params.id))));
  app.delete('/api/llm/runs/:id',(req,res)=>{llmAgent.deleteRun(studio,String(req.params.id));res.json({ok:true});});
  app.post('/api/llm/runs/:id/message',(req,res)=>res.json(llmAgent.sendMessage(studio,String(req.params.id),req.body)));
  app.post('/api/llm/runs/:id/cancel',(req,res)=>res.json(llmAgent.cancelRun(studio,String(req.params.id))));
  app.post('/api/llm/runs/:id/resume',(req,res)=>res.json(llmAgent.resumeRun(studio,String(req.params.id))));
  const uploadTotals=new WeakMap<Request,number>();
  const storage:multer.StorageEngine={
    _handleFile(req,file,callback){
      const chunks:Buffer[]=[];let size=0,done=false;
      file.stream.on('data',(chunk:Buffer)=>{
        if(done)return;size+=chunk.length;const total=(uploadTotals.get(req)??0)+chunk.length;uploadTotals.set(req,total);
        if(total>500*1024*1024){done=true;chunks.length=0;callback(new multer.MulterError('LIMIT_FILE_SIZE'));return;}
        chunks.push(chunk);
      });
      file.stream.on('end',()=>{if(!done){done=true;callback(null,{buffer:Buffer.concat(chunks),size});}});
      file.stream.on('error',error=>{if(!done){done=true;callback(error);}});
    },
    _removeFile(_req,file,callback){delete (file as Partial<Express.Multer.File>).buffer;callback(null);}
  };
  const upload=multer({storage,limits:{fileSize:200*1024*1024,files:110,fields:10,fieldSize:1024*1024}});
  app.use('/api/import',(req,res,next)=>{if(Number(req.headers['content-length']??0)>500*1024*1024)return res.status(413).json({error:'한 번에 최대 500MB까지 가져올 수 있습니다.'});next();});
  app.post('/api/import',upload.array('files',110),async(req,res)=>{
    const rawFolderId=req.body.folderId;
    const folderId=folderIdSchema.parse(rawFolderId===undefined||rawFolderId===''||rawFolderId==='null'?null:rawFolderId);
    if(folderId)studio.folder(folderId);
    const all={projects:[] as Project[],styles:[] as StylePreset[],warnings:[] as string[]};
    for(const file of (req.files as Express.Multer.File[]??[])){try{const result=await studio.importFile(Buffer.from(file.originalname,'latin1').toString('utf8'),file.buffer,folderId);all.projects.push(...result.projects);all.styles.push(...result.styles);all.warnings.push(...result.warnings);}catch(e){all.warnings.push(`${file.originalname}: ${e instanceof Error?e.message:'불러오기 실패'}`);}}
    res.json(all);
  });
  app.post('/api/projects/:id/assets',upload.single('file'),async(req,res)=>{
    if(!req.file)throw new StudioError('이미지 파일을 선택하세요.');
    const kind=z.enum(['imported','reference','edited']).parse(req.body.kind??'imported');
    res.status(201).json(await studio.saveAsset(String(req.params.id),req.body.presetId||null,req.file.buffer,kind,req.file.originalname,kind!=='reference'));
  });
  // Browser-only RisuAI prompt preset (.risup/.risupreset/.json) & variable controller endpoints (isolated from MCP)
  // Built-in preset stays usable even when allowMcpAgentCall is enabled; external .risup imports & presets lock for license protection.
  const assertRisuPresetAllowed = (presetId?: string) => {
    if (!studio.store.settings.allowMcpAgentCall) return;
    if (presetId && studio.store.getRisuPreset(presetId)?.builtin) return;
    throw new StudioError('외부 AI(MCP)의 내장 AI 에이전트 호출이 허용된 상태에서는 라이선스 보호를 위해 외부 RisuAI 프리셋 기능을 사용할 수 없습니다. 기본 내장 프리셋은 계속 사용할 수 있어요.', 403);
  };
  app.get('/api/llm/risu-presets',(_req,res)=>res.json(studio.store.listRisuPresets()));
  app.post('/api/llm/risu-presets/import',upload.single('file'),(req,res)=>{
    assertRisuPresetAllowed();
    if(!req.file)throw new StudioError('불러올 .risup / .risupreset / .json 파일을 선택하세요.');
    const origName=Buffer.from(req.file.originalname,'latin1').toString('utf8');
    const parsed=parseRisuPresetFile(origName,req.file.buffer);
    const saved=studio.store.putRisuPreset(parsed);
    const { blocks, ...summary } = saved;
    res.status(201).json({ ...summary, blockCount: blocks.length });
  });
  app.patch('/api/llm/risu-presets/:id',(req,res)=>{
    const pid=String(req.params.id);
    assertRisuPresetAllowed(pid);
    const patch=z.object({ name:name.optional(), enabled:z.boolean().optional(), variables:z.record(z.string().max(160),z.string().max(20000)).optional() }).strict().parse(req.body);
    res.json(studio.store.updateRisuPreset(pid,patch));
  });
  app.get('/api/llm/risu-presets/:id/preview',(req,res)=>{
    const pid=String(req.params.id);
    assertRisuPresetAllowed(pid);
    const preset=studio.store.getRisuPreset(pid);
    if(!preset)throw new StudioError('RisuAI 프리셋을 찾을 수 없습니다.',404);
    res.json(renderRisuPresetPrompt(preset));
  });
  app.delete('/api/llm/risu-presets/:id',(req,res)=>{
    const pid=String(req.params.id);
    assertRisuPresetAllowed(pid);
    studio.store.deleteRisuPreset(pid);
    res.json({ok:true});
  });
  app.get('/api/folders/:id/export-bundle',async(req,res)=>{
    const rawId=String(req.params.id);
    const folderId=rawId==='unfiled'?null:rawId;
    const bundle=await studio.exportFolderBundle(folderId);
    res.setHeader('Content-Type','application/zip');
    res.setHeader('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(bundle.filename)}`);
    res.send(bundle.buffer);
  });
  app.delete('/api/assets/:id',async(req,res)=>{await studio.deleteAsset(String(req.params.id));res.json({ok:true});});
  app.post('/api/assets/delete',async(req,res)=>{const input=z.object({assetIds:z.array(name).min(1).max(1000)}).strict().parse(req.body);res.json(await studio.deleteAssets(input.assetIds));});
  app.post('/api/assets/:id/select',(req,res)=>res.json(studio.selectAsset(String(req.params.id))));
  app.post('/api/export',async(req,res)=>res.json(await studio.export(req.body)));
  app.get('/api/exports/:id/download',(req,res)=>{const eid=String(req.params.id);if(!uuid.test(eid))throw new StudioError('잘못된 내보내기 ID입니다.');res.download(path.join(studio.store.exportsDir,eid,'assets.zip'),'NAI-Studio-assets.zip');});
  app.use('/assets-store',express.static(studio.store.assetsDir,{dotfiles:'deny',maxAge:86400000,immutable:true}));
  app.post('/automation/:tool',async(req,res)=>{
    if(!sameSecret((req.get('authorization')??'').replace(/^Bearer /,''),automationToken))return res.status(403).json({error:'MCP 연결 인증이 필요합니다.'});
    res.json(await runAutomation(studio,String(req.params.tool),req.body,llmAgent));
  });
  const web=path.join(ROOT,'dist','web');
  if(existsSync(web)){app.use(express.static(web));app.get('/{*path}',(_req,res)=>res.sendFile(path.join(web,'index.html')));}else app.get('/',(_req,res)=>res.type('text').send('NAI Studio 서버가 실행 중입니다. npm run build 후 다시 시작하거나 npm run dev:ui를 실행하세요.'));
  app.use((err:unknown,_req:Request,res:Response,_next:NextFunction)=>{
    if(res.headersSent)return;
    if(err instanceof ZodError)return res.status(400).json({error:err.issues.map(i=>`${i.path.join('.')}: ${i.message}`).join('\n')});
    if(err instanceof multer.MulterError)return res.status(413).json({error:'파일 개수 또는 크기가 가져오기 제한을 넘었습니다.'});
    const status=err instanceof StudioError?err.status:400;res.status(status).json({error:err instanceof Error?err.message:'작업을 처리하지 못했습니다.'});
  });
  return app;
}

export async function runAutomation(studio:Studio,tool:string,args:unknown,llmAgent=new LlmAgentManager()) {
  switch(tool){
    case 'run_studio_agent':{
      if(!studio.store.settings.allowMcpAgentCall)throw new StudioError('현재 스튜디오 설정에서 외부 MCP의 내장 AI 에이전트 호출이 잠겨 있습니다. 사용자가 [설정 → 내장 AI API → 외부 AI(MCP)에서 내장 AI 에이전트 호출 허용] 체크박스를 켠 뒤에만 호출할 수 있습니다.',403);
      const spec=mcpRunAgentSchema.parse(args);
      const started=llmAgent.startRun(studio,{mode:spec.mode,projectId:spec.projectId,projectIds:spec.projectIds,instruction:spec.instruction,allowQueueGeneration:false});
      if(spec.wait===false)return {id:started.id,status:started.status,totalProjects:started.totalProjects};
      const done=await llmAgent.waitForRun(studio,started.id);
      return {id:done.id,status:done.status,totalProjects:done.totalProjects,completedProjects:done.completedProjects,failedProjects:done.failedProjects,usage:done.usage,reply:done.reply,error:done.error};
    }
    case 'get_asset_for_edit':return getAssetForEdit(studio,args);
    case 'import_edited_asset':return importEditedAsset(studio,args);
    case 'list_folders':z.object({}).strict().parse(args);return studio.listFolders();
    case 'create_folder':return studio.createFolder(args);
    case 'move_characters':return studio.moveProjects(args);
    case 'list_characters':{
      const input=folderListSchema.parse(args);if(input.folderId)studio.folder(input.folderId);
      const folderNames=new Map(studio.listFolders().map(folder=>[folder.id,folder.name]));
      const matching=studio.store.list<Project>('projects').filter(p=>input.folderId===undefined||(p.folderId??null)===input.folderId);
      const offset=input.offset??0;
      const result=matching.slice(offset,input.limit===undefined?undefined:offset+input.limit).map(p=>({
        id:p.id,name:p.name,exportName:p.exportName,folderId:p.folderId??null,folderName:p.folderId?folderNames.get(p.folderId)??null:null,
        stylePresetName:studio.resolveProjectStyle(p)?.name??null,
        hasSheet:!!p.sheet,hasCharacterTags:!!p.characterTags,designStatus:designStatus(p,studio.resolveProjectSettings(p).model),
        presetCount:p.presets.length,enabledPresetCount:p.presets.filter(s=>s.enabled).length,
        promptedPresetCount:p.presets.filter(s=>s.enabled&&s.prompt.trim()).length,imageCount:p.presets.filter(s=>s.resultAssetId).length,
      }));
      // Fail with actionable pagination instead of sending a list that a host truncates halfway through a character.
      if(Buffer.byteLength(JSON.stringify(result),'utf8')>40_000)throw new StudioError(`목록이 응답 크기 제한을 넘습니다(대상 ${matching.length}명). 같은 folderId 필터를 유지하고 limit:10, offset:${offset}으로 다시 조회한 뒤 offset을 10씩 늘려 빈 배열까지 읽으세요.`,413);
      return result;
    }
    case 'read_character':return studio.project(z.object({projectId:name}).strict().parse(args).projectId);
    case 'get_design_brief':{const proj=studio.project(z.object({projectId:name}).strict().parse(args).projectId);const st=studio.resolveProjectStyle(proj);return buildDesignBrief(proj,studio.resolveProjectSettings(proj),studio.store.list<GuideModule>('modules'),st?{id:st.id,name:st.name}:null);}
    case 'create_character':{const spec=projectCreateSchema.parse(args);validateAgentTags(spec.characterTags??'');validateAgentTags(spec.negativeTags??'');validateAgentTags(spec.characterNaturalLanguage??'');return studio.createProject(spec);}
    case 'apply_character_plan':{const plan=agentPlanSchema.parse(args);const project=studio.saveAgentPlan(plan);return {...project,promptReview:inspectPromptPlan(plan,studio.resolveProjectSettings(project)),tagVerificationNote:'형식 검사 결과이며 태그의 학습 여부·그림 품질을 보증하지 않습니다. 불확실한 태그는 lookup_prompt_tags로 확인하세요.'};}
    case 'delete_presets':{const spec=z.object({projectId:name,all:z.boolean().optional(),presetIds:z.array(name).min(1).max(1000).optional()}).strict().parse(args);return studio.deletePresets(spec.projectId,{all:spec.all,presetIds:spec.presetIds});}
    case 'set_preset_seed':return studio.setPresetSeed(args);
    case 'update_style_prompts':return studio.updateStylePromptsByAgent(args);
    case 'list_modules':z.object({}).strict().parse(args);return {modules:studio.listEnabledModules(),note:'현재 ON(활성) 상태인 모듈 목록입니다. 필요한 모듈의 본문은 read_module(moduleId)로 읽어 참고하세요. OFF 모듈은 숨겨져 있으며 읽을 수 없습니다.'};
    case 'read_module':return studio.readEnabledModule(args);
    case 'lookup_prompt_tags':return lookupPromptTags(tagLookupSchema.parse(args), fetch, studio.tagLookupOptions());
    case 'get_generation_settings':z.object({}).strict().parse(args);return {settings:studio.store.settings,emotions:EMOTIONS.map(([key,label])=>({key,label})),note:studio.store.settings.allowAiStyleEdit?'사용자가 AI 화풍·퀄리티 수정을 허용했습니다. 사용자가 그림체·화풍·퀄리티 작성을 요청하면 update_style_prompts 도구로 공통 화풍·퀄리티를 변경할 수 있습니다.':'사용자 전용 설정입니다. AI 화풍 수정이 잠겨 있으므로 변경하거나 캐릭터 태그에 화풍을 덮어쓰면 안 됩니다.'};
    case 'queue_generation':return studio.enqueueAgent(batchSchema.parse(args));
    case 'get_queue_status':z.object({}).strict().parse(args);return {paused:studio.store.paused,activeAccountId:studio.store.meta('activeAccountId'),jobs:studio.store.list<Job>('jobs').map(j=>({id:j.id,batchId:j.batchId,projectId:j.projectId,presetId:j.presetId,projectName:j.projectName,presetLabel:j.presetLabel,status:j.status,error:j.error,assetId:j.assetId})),accounts:studio.store.accounts().map(a=>({id:a.id,name:a.name,status:a.status,quota:a.quota}))};
    case 'pause_generation':z.object({}).strict().parse(args);return studio.pause();
    case 'resume_generation':z.object({}).strict().parse(args);return studio.resume();
    case 'export_assets':return studio.export(exportSchema.parse(args));
    case 'import_character_files':{
      const input=importCharacterFilesSchema.parse(args),results=[];
      if(input.folderId)studio.folder(input.folderId);
      for(const filename of input.paths){if(!path.isAbsolute(filename))throw new StudioError('파일 경로는 절대 경로여야 합니다.');if(!/\.(png|charx|json|txt|md|tar|zip)$/i.test(filename))throw new StudioError('지원하지 않는 가져오기 형식입니다.');const s=await stat(filename);if(!s.isFile()||s.size>200*1024*1024)throw new StudioError('200MB 이하의 파일만 가져올 수 있습니다.');results.push(await studio.importFile(path.basename(filename),await readFile(filename),input.folderId));}return results;
    }
    default:throw new StudioError('지원하지 않는 AI 도구입니다. 사용자 전용 설정 변경은 허용되지 않습니다.',403);
  }
}

function acquireServerLock(dir:string){
  mkdirSync(dir,{recursive:true});const file=path.join(dir,'server.lock'),value=JSON.stringify({pid:process.pid,instance:randomBytes(16).toString('hex')});
  if(existsSync(file)){
    let alive=true;
    // Container restarts can reuse the same PID (e.g. PID 1) after SIGKILL.
    try{const pid=JSON.parse(readFileSync(file,'utf8')).pid;if(!Number.isInteger(pid)||pid<1)throw new Error('invalid');if(pid===process.pid)alive=false;else try{process.kill(pid,0);}catch(error){alive=(error as NodeJS.ErrnoException).code!=='ESRCH';}}
    catch{alive=Date.now()-statSync(file).mtimeMs<30000;}
    if(alive)throw new Error('같은 데이터 폴더의 Nyoru Studio가 이미 실행 중입니다.');
    try{unlinkSync(file);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  writeFileSync(file,value,{flag:'wx'});
  return ()=>{try{if(readFileSync(file,'utf8')===value)unlinkSync(file);}catch{}};
}
export function startServer(){
  const release=acquireServerLock(DATA_DIR);let store:Store;
  try{store=new Store(DATA_DIR);}catch(error){release();throw error;}
  const studio=new Studio(store);let closing=false;
  const shutdown=(exitCode=0)=>{if(closing)return;closing=true;server.close(()=>{});void studio.close().then(()=>{store.close();release();process.exit(exitCode);});};
  let app:ReturnType<typeof createApp>;
  try{app=createApp(studio,{port:PORT,shutdown:()=>shutdown()});}catch(error){void studio.close();store.close();release();throw error;}
  const server=app.listen(PORT,HOST,()=>console.log(`Nyoru Studio http://${HOST==='0.0.0.0'?'127.0.0.1':HOST}:${PORT}`));
  server.on('error',e=>{console.error(e instanceof Error?e.message:'서버를 시작하지 못했습니다.');shutdown(1);});
  process.once('exit',release);process.on('SIGINT',()=>shutdown());process.on('SIGTERM',()=>shutdown());
  return {server,studio,store};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){try{startServer();}catch(error){console.error(error instanceof Error?error.message:'서버 시작 실패');process.exitCode=1;}}
