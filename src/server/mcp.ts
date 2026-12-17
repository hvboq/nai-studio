import { createStudioMcpServer, studioMcpResult } from './mcp-server.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const rawBase=process.env.NAI_STUDIO_URL??`http://127.0.0.1:${process.env.NAI_STUDIO_PORT??3210}`;
const target=new URL(rawBase);if(!['127.0.0.1','localhost','[::1]'].includes(target.hostname)||target.protocol!=='http:'||target.username||target.password||target.search||target.hash||(target.pathname&&target.pathname!=='/'))throw new Error('MCP 연결은 로컬 NAI Studio에만 허용됩니다.');
const base=target.origin;
const data=process.env.NAI_STUDIO_DATA_DIR??path.join(root,'data');
async function isStudioReady(timeout:number){
  try{const response=await fetch(base+'/api/health',{redirect:'error',signal:AbortSignal.timeout(timeout)});if(!response.ok)return false;const health=await response.json() as {ok?:unknown;name?:unknown}|null;return health?.ok===true&&(health?.name==='Nyoru Studio'||health?.name==='NAI Studio');}catch{return false;}
}
async function ensureServer(){
  if(await isStudioReady(1500))return;
  const child=spawn(process.execPath,[path.join(root,'dist','server','index.js')],{cwd:root,detached:true,windowsHide:true,stdio:'ignore',env:{...process.env,NAI_STUDIO_PORT:target.port||'3210',NAI_STUDIO_DATA_DIR:data}});child.unref();
  for(let i=0;i<40;i++){await new Promise(r=>setTimeout(r,250));if(await isStudioReady(1000))return;}
  throw new Error('Nyoru Studio를 시작하지 못했습니다. 실행 바로가기로 앱을 먼저 실행하세요.');
}
await ensureServer();
const token=(await readFile(path.join(data,'mcp-token'),'utf8')).trim();
async function call(tool:string,args:unknown){
  try{
    const response=await fetch(`${base}/automation/${encodeURIComponent(tool)}`,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify(args),signal:AbortSignal.timeout(115000)});
    const body=await response.json();
    return studioMcpResult(tool,body,!response.ok);
  }catch{return{content:[{type:'text' as const,text:'Nyoru Studio 연결이 끊겼거나 작업 응답 시간이 초과되었습니다. 작업 상태를 먼저 확인하세요.'}],isError:true};}
}
const server=createStudioMcpServer(call);
await server.connect(new StdioServerTransport());
