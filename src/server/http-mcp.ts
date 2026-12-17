import express, { type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ZodError } from 'zod';
import { StudioError } from './studio.js';
import { createStudioMcpServer, studioMcpResult } from './mcp-server.js';
import { loadHexToken, redactSecrets, sameSecret } from './security.js';

const risuOrigins = new Set(['https://risuai.net', 'tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']);
const corsHeaders = ['content-type', 'accept', 'authorization', 'mcp-protocol-version', 'mcp-session-id'];

function allowedOrigin(origin: string) {
  if (risuOrigins.has(origin)) return true;
  try {
    const url = new URL(origin);
    return url.origin === origin && ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

function rpcError(res: Response, status: number, message: string, code = -32000) {
  return res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/** A separate capability URL lets URL-only MCP clients connect without exposing the internal automation token. */
export function createHttpMcp(dataDir: string, dispatch: (tool: string, args: unknown) => Promise<unknown>) {
  const token = loadHexToken(dataDir, 'http-mcp-token', 'HTTP MCP 연결 인증 파일이 손상되었습니다.');
  const router = express.Router();
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const match = /^\/([a-f0-9]{64})$/.exec(req.path);
    if (!match || !sameSecret(match[1], token)) return rpcError(res, 403, 'HTTP MCP 연결 인증이 필요합니다.');
    const origin = req.get('origin');
    const fetchSite = req.get('sec-fetch-site')?.toLowerCase();
    if (origin && !allowedOrigin(origin)) return rpcError(res, 403, '허용되지 않은 요청 출처입니다.');
    if (!origin && fetchSite === 'cross-site') return rpcError(res, 403, '허용되지 않은 요청 출처입니다.');
    res.vary('Origin');
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');
    }
    if (req.method === 'OPTIONS') {
      const requestedMethod = req.get('access-control-request-method');
      const requestedHeaders = (req.get('access-control-request-headers') ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
      if (requestedMethod && !['POST', 'GET', 'DELETE', 'OPTIONS'].includes(requestedMethod.toUpperCase())) return rpcError(res, 403, '허용되지 않은 요청 방식입니다.');
      if (requestedHeaders.some(header => !corsHeaders.includes(header))) return rpcError(res, 403, '허용되지 않은 요청 헤더입니다.');
      res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', corsHeaders.join(', '));
      if (origin && req.get('access-control-request-private-network') === 'true') res.setHeader('Access-Control-Allow-Private-Network', 'true');
      return res.status(204).end();
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return rpcError(res, 405, '이 연결은 POST 방식의 Streamable HTTP MCP를 사용합니다.');
    }
    next();
  });
  router.use(express.json({ limit: '12mb' }));
  router.use(async (req, res) => {
    const server = createStudioMcpServer(async (tool, args) => {
      try { return studioMcpResult(tool, await dispatch(tool, args)); }
      catch (error) {
        const rawMessage = error instanceof ZodError ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n')
          : error instanceof StudioError ? error.message : '작업을 처리하지 못했습니다. Nyoru Studio에서 상태를 확인하세요.';
        return studioMcpResult(tool, { error: redactSecrets(rawMessage, [token]) }, true);
      }
    }, 'http');
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await server.close(); } };
    res.once('close', () => { void close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent && !res.destroyed) rpcError(res, 500, 'MCP 요청을 처리하지 못했습니다.', -32603);
      await close();
    } finally {
      if (res.writableEnded || res.destroyed) await close();
    }
  });
  router.use((error: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
    if (res.headersSent) return;
    const status = (error as { status?: number })?.status === 413 ? 413 : 400;
    rpcError(res, status, status === 413 ? 'MCP 요청 크기는 최대 12MB입니다.' : '올바른 JSON 요청이 필요합니다.', -32700);
  });
  return {
    router,
    integration: (port: number) => ({ url: `http://127.0.0.1:${port}/mcp/${token}`, transport: 'streamable-http' as const }),
    redact: (message: string) => redactSecrets(message, [token]),
  };
}
