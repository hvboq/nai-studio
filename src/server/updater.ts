import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { UpdateCheckResult } from '../shared/types.js';
import { assertNoSymlinkInSubpathSync, resolveInsideDir } from './path-safety.js';
import { readSafeZip, validateArchiveEntryName } from './zip-safety.js';

let cached: { repo: string; at: number; result: UpdateCheckResult & { zipAssetUrl?: string | null } } | null = null;
const CACHE_TTL_MS = 15 * 60 * 1000;
const ALLOWED_PREFIXES = ['dist/', 'src/', 'scripts/'];
const ALLOWED_FILES = new Set(['package.json', 'package-lock.json', 'README.md', 'index.html', 'NAI-Studio.cmd', 'Stop-NAI-Studio.cmd', 'Nyoru-Studio.cmd', 'Stop-Nyoru-Studio.cmd', 'tsconfig.json', 'tsconfig.server.json', 'vite.config.ts']);

export function normalizeGithubRepo(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const urlMatch = trimmed.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/.*)?$/i);
  const candidate = urlMatch ? urlMatch[1]! : (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed) ? trimmed : '');
  if (!candidate) return '';
  const [owner, repo] = candidate.split('/');
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return '';
  return candidate;
}

const TRUSTED_GITHUB_DOWNLOAD_HOSTS = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'] as const;

function assertTrustedGithubDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('신뢰할 수 없는 다운로드 주소입니다.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    !TRUSTED_GITHUB_DOWNLOAD_HOSTS.some(h => host === h || host.endsWith(`.${h}`))
  ) {
    throw new Error('신뢰할 수 없는 다운로드 주소입니다.');
  }
  return parsed;
}

function parseSemver(v: string): [number, number, number] | null {
  const m = v.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isNewerVersion(current: string, latest: string): boolean {
  const c = parseSemver(current), l = parseSemver(latest);
  if (!c || !l) return latest.trim().replace(/^v/i, '') !== current.trim().replace(/^v/i, '');
  for (let i = 0; i < 3; i++) {
    if (l[i]! > c[i]!) return true;
    if (l[i]! < c[i]!) return false;
  }
  return false;
}

export async function checkGithubUpdate(rootDir: string, configuredRepo?: string, force = false): Promise<UpdateCheckResult & { zipAssetUrl?: string | null }> {
  let currentVersion = '0.3.0';
  let pkgRepo = '';
  try {
    const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as { version?: string; repository?: string | { url?: string } };
    if (pkg.version) currentVersion = pkg.version;
    const rawRepo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    pkgRepo = normalizeGithubRepo(rawRepo);
  } catch { /* fallback */ }

  const repo = normalizeGithubRepo(configuredRepo) || normalizeGithubRepo(process.env.NAI_STUDIO_GITHUB_REPO) || pkgRepo;
  if (!repo) {
    return { configured: false, repo: '', currentVersion, latestVersion: null, updateAvailable: false, releaseUrl: null, releaseNotes: null, publishedAt: null, zipAssetUrl: null };
  }
  if (!force && cached && cached.repo === repo && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.result;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': `NAI-Studio/${currentVersion}` },
        redirect: 'error',
        signal: controller.signal,
      });
      if (res.status === 404) {
        const empty = { configured: true, repo, currentVersion, latestVersion: null, updateAvailable: false, releaseUrl: `https://github.com/${repo}/releases`, releaseNotes: null, publishedAt: null, zipAssetUrl: null };
        cached = { repo, at: Date.now(), result: empty };
        return empty;
      }
      if (!res.ok) throw new Error(`GitHub 응답 오류 (${res.status})`);
      const data = await res.json() as { tag_name?: string; html_url?: string; body?: string; published_at?: string; assets?: Array<{ name?: string; browser_download_url?: string }> };
      const latestVersion = (data.tag_name ?? '').replace(/^v/i, '') || null;
      const updateAvailable = latestVersion ? isNewerVersion(currentVersion, latestVersion) : false;
      const zipAsset = (data.assets ?? []).find(a => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.zip') && typeof a.browser_download_url === 'string');
      const result = {
        configured: true, repo, currentVersion, latestVersion, updateAvailable,
        releaseUrl: data.html_url ?? `https://github.com/${repo}/releases`,
        releaseNotes: typeof data.body === 'string' ? data.body.slice(0, 4000) : null,
        publishedAt: data.published_at ?? null,
        zipAssetUrl: zipAsset?.browser_download_url ?? null,
      };
      cached = { repo, at: Date.now(), result };
      return result;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return {
      configured: true, repo, currentVersion, latestVersion: null, updateAvailable: false,
      releaseUrl: `https://github.com/${repo}/releases`, releaseNotes: null, publishedAt: null, zipAssetUrl: null,
      error: error instanceof Error ? error.message : '업데이트 확인 실패',
    };
  }
}

async function readLimitedBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('업데이트 파일 크기가 허용 범위를 초과했습니다.');
  }
  if (!response.body) throw new Error('업데이트 응답 본문이 비어 있습니다.');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('업데이트 파일 크기가 허용 범위를 초과했습니다.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

/** Validate and apply an update ZIP buffer inside rootDir while blocking Zip Slip, bombs, and symlinks. */
export function applyUpdateZipBuffer(zipBuffer: Buffer, rootDir: string): number {
  const files = readSafeZip(zipBuffer, {
    maxEntries: 5000,
    maxUnpackedBytes: 150 * 1024 * 1024,
    maxEntryBytes: 30 * 1024 * 1024,
    maxCompressionRatio: 100,
  });
  if (!files.size) throw new Error('업데이트 압축 파일이 비어 있습니다.');

  const seenPostStrip = new Set<string>();
  const prepared: Array<{ dest: string; data: Buffer }> = [];
  for (const [rawRel, data] of files) {
    const parts = rawRel.split('/');
    const rel = parts.length > 1 && !ALLOWED_FILES.has(parts[0]!) && !ALLOWED_PREFIXES.some(p => rawRel.startsWith(p))
      ? validateArchiveEntryName(parts.slice(1).join('/'))
      : rawRel;
    if (!rel || rel.startsWith('data/') || rel.startsWith('node_modules/')) continue;
    if (!ALLOWED_FILES.has(rel) && !ALLOWED_PREFIXES.some(prefix => rel.startsWith(prefix))) continue;
    const lower = rel.toLocaleLowerCase('en-US');
    if (seenPostStrip.has(lower)) {
      throw new Error(`업데이트 압축 파일에 중복 경로가 있습니다: ${rel}`);
    }
    seenPostStrip.add(lower);
    const dest = resolveInsideDir(rootDir, rel);
    assertNoSymlinkInSubpathSync(rootDir, dest);
    prepared.push({ dest, data });
  }

  if (!prepared.length) throw new Error('적용 가능한 업데이트 파일을 찾지 못했습니다.');
  for (const { dest, data } of prepared) {
    assertNoSymlinkInSubpathSync(rootDir, dest);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, data);
  }
  return prepared.length;
}

export async function applyGithubUpdate(rootDir: string, configuredRepo?: string): Promise<{ updatedTo: string; filesWritten: number }> {
  const info = await checkGithubUpdate(rootDir, configuredRepo, true);
  if (!info.updateAvailable || !info.latestVersion) throw new Error('적용할 새 업데이트가 없습니다.');
  if (!info.zipAssetUrl) throw new Error('Release에 배포용 .zip 파일이 첨부되어 있지 않습니다. GitHub 페이지에서 직접 내려받아 주세요.');
  let currentUrl = assertTrustedGithubDownloadUrl(info.zipAssetUrl);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let zipBuffer: Buffer;
  try {
    let res: Response | undefined;
    for (let hops = 0; hops < 5; hops++) {
      res = await fetch(currentUrl.href, {
        headers: { 'User-Agent': 'NAI-Studio-Updater' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) throw new Error('업데이트 다운로드 리다이렉트 주소가 비어 있습니다.');
        currentUrl = assertTrustedGithubDownloadUrl(new URL(location, currentUrl).href);
        continue;
      }
      break;
    }
    if (!res || (res.status >= 300 && res.status < 400)) throw new Error('업데이트 다운로드 리다이렉트 횟수가 너무 많습니다.');
    if (!res.ok) throw new Error(`업데이트 파일 다운로드 실패 (${res.status})`);
    zipBuffer = await readLimitedBuffer(res, 30 * 1024 * 1024);
  } finally {
    clearTimeout(timer);
  }

  const filesWritten = applyUpdateZipBuffer(zipBuffer, rootDir);
  cached = null;
  return { updatedTo: info.latestVersion, filesWritten };
}
