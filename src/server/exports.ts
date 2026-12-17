import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import type { Asset, ExportOptions, ExportResult, Preset, Project } from '../shared/types.js';
import { resolveInsideDir } from './path-safety.js';

export interface ExportItem { asset: Asset; project: Project; preset: Preset | null; filePath: string }

/** Reject names instead of silently changing a user-visible asset name. */
export function validateExportName(name: string, label = '파일 이름'): string {
  if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\x00-\x1f]/u.test(name) || /[. ]$/u.test(name)) {
    throw new Error(`${label}에 사용할 수 없는 이름입니다: ${JSON.stringify(name)}`);
  }
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name)) {
    throw new Error(`${label}은 Windows 예약 이름입니다: ${name}`);
  }
  if (Buffer.byteLength(name, 'utf8') > 240) throw new Error(`${label}이 너무 깁니다: ${name}`);
  return name;
}

export async function createExport(items: ExportItem[], options: ExportOptions, exportDir: string): Promise<ExportResult> {
  const quality = options.quality ?? 80;
  const maxSide = options.maxSide ?? 0;
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) throw new Error('WebP 품질은 1~100의 정수여야 합니다.');
  if (!Number.isInteger(maxSide) || maxSide < 0 || maxSide > 16384) throw new Error('최대 크기는 0~16384의 정수여야 합니다.');
  const keyFilter = options.presetKeys ? new Set(options.presetKeys.map(k => k.trim().toLowerCase())) : null;
  const selected = items.filter(({ asset, project, preset }) =>
    (!options.projectIds || options.projectIds.includes(project.id)) &&
    (!options.presetIds || (preset && options.presetIds.includes(preset.id))) &&
    (!keyFilter || (preset && (keyFilter.has(preset.key.toLowerCase()) || keyFilter.has(preset.label.trim().toLowerCase())))) &&
    (!options.assetIds || options.assetIds.includes(asset.id)));
  if (!selected.length) throw new Error('내보낼 이미지가 없습니다.');
  const folders = options.folders ?? true;
  const seen = new Set<string>();
  const folderOwners = new Map<string, string>();
  const planned = selected.map(item => {
    const projectName = validateExportName(item.project.exportName, '캐릭터 내보내기 이름');
    const key = validateExportName(item.preset?.key ?? path.parse(item.asset.filename).name, '프리셋 키');
    const filename = validateExportName(`${projectName}_${key}.webp`);
    if (folders) {
      const owner = folderOwners.get(projectName.toLocaleLowerCase('en-US'));
      if (owner && owner !== item.project.id) throw new Error(`서로 다른 캐릭터의 내보내기 폴더 이름이 겹칩니다: ${projectName}`);
      folderOwners.set(projectName.toLocaleLowerCase('en-US'), item.project.id);
    }
    const name = folders ? `${projectName}/${filename}` : filename;
    const collisionKey = name.toLocaleLowerCase('en-US');
    if (seen.has(collisionKey)) throw new Error(`내보내기 파일 이름이 겹칩니다: ${name}`);
    seen.add(collisionKey);
    return { ...item, name };
  });

  const id = randomUUID();
  const root = path.resolve(exportDir, id);
  const folderPath = path.join(root, 'files');
  await mkdir(root, { recursive: false }).catch(async error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(path.resolve(exportDir), { recursive: true });
    await mkdir(root);
  });
  try {
    const zip = new AdmZip();
    const files: ExportResult['files'] = [];
    let totalBytes = 0;
    for (const item of planned) {
      // Buffer input avoids libvips retaining a source file handle on Windows.
      let pipeline = sharp(await readFile(item.filePath), { limitInputPixels: 64 * 1024 * 1024, failOn: 'error' }).rotate();
      if (maxSide) pipeline = pipeline.resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true });
      const buffer = await pipeline.webp({ quality, alphaQuality: 100 }).toBuffer();
      totalBytes += buffer.length;
      if (totalBytes > 500 * 1024 * 1024) throw new Error('내보내기 용량이 500 MB를 넘었습니다. 나누어 내보내 주세요.');
      const target = resolveInsideDir(folderPath, ...item.name.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, buffer, { flag: 'wx' });
      zip.addFile(item.name, buffer);
      files.push({ name: item.name, size: buffer.length, assetId: item.asset.id });
    }
    await writeFile(path.join(root, 'assets.zip'), zip.toBuffer(), { flag: 'wx' });
    return { id, files, totalBytes, downloadUrl: `/api/exports/${id}/download`, folderPath };
  } catch (error) {
    // Only the directory allocated by this invocation is removed; inputs are never touched.
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
