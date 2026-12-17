import { inflateRawSync } from 'node:zlib';

export interface SafeZipLimits {
  maxEntries: number;
  maxUnpackedBytes: number;
  maxEntryBytes?: number;
  maxCompressionRatio?: number;
}

/** Reject ambiguous paths, control chars, traversal, drive letters, and leading slashes. */
export function validateArchiveEntryName(input: string): string {
  if (/[\x00-\x1f]/u.test(input) || input.includes('\uFFFD')) {
    throw new Error('압축 파일에 잘못된 경로 이름이 있습니다.');
  }
  const name = input.replaceAll('\\', '/');
  if (name.startsWith('/') || /^[A-Za-z]:/u.test(name)) {
    throw new Error(`압축 파일의 절대 경로는 허용되지 않습니다: ${input}`);
  }
  const parts = name.split('/');
  if (parts.includes('..') || parts.some(part => /^[A-Za-z]:/u.test(part))) {
    throw new Error(`압축 파일의 상위 경로는 허용되지 않습니다: ${input}`);
  }
  return parts.filter(part => part !== '' && part !== '.').join('/');
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value >>> 0;
});

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Parse a ZIP archive strictly in memory after validating central/local headers,
 * rejecting Zip Slip paths, symlinks/reparse points, zip bombs, and overlapping ranges.
 */
export function readSafeZip(buffer: Buffer, limits: SafeZipLimits): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('손상되었거나 지원하지 않는 ZIP 파일입니다.');
  const count = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdStart = buffer.readUInt32LE(eocd + 16);
  if (
    buffer.readUInt16LE(eocd + 4) ||
    buffer.readUInt16LE(eocd + 6) ||
    buffer.readUInt16LE(eocd + 8) !== count ||
    count === 0xffff ||
    cdStart === 0xffffffff ||
    cdSize === 0xffffffff
  ) {
    throw new Error('분할 ZIP/ZIP64는 지원하지 않습니다.');
  }
  if (count > limits.maxEntries || cdStart > eocd || cdStart + cdSize > eocd) {
    throw new Error('ZIP 항목 수나 디렉터리가 허용 범위를 넘었습니다.');
  }

  const maxRatio = limits.maxCompressionRatio ?? 100;
  let offset = cdStart;
  let total = 0;
  let totalDeflatedUnpacked = 0;
  let totalDeflatedCompressed = 0;
  const names = new Set<string>();
  const descriptors: Array<{
    name: string;
    localStart: number;
    start: number;
    end: number;
    size: number;
    method: number;
    crc: number;
    directory: boolean;
  }> = [];

  for (let i = 0; i < count; i++) {
    if (offset + 46 > cdStart + cdSize || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('잘못된 ZIP 디렉터리입니다.');
    }
    const versionMadeBy = buffer.readUInt16LE(offset + 4);
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const expectedCrc = buffer.readUInt32LE(offset + 16);
    const compressed = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const attributes = buffer.readUInt32LE(offset + 38);
    const local = buffer.readUInt32LE(offset + 42);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > cdStart + cdSize || compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) {
      throw new Error('잘못된 ZIP 항목 또는 ZIP64 항목입니다.');
    }
    if ((flags & 1) || ![0, 8].includes(method)) {
      throw new Error('암호화되었거나 지원하지 않는 ZIP 압축 방식입니다.');
    }
    const unixType = (attributes >>> 16) & 0xf000;
    if (unixType && ![0x8000, 0x4000].includes(unixType)) {
      throw new Error('ZIP의 심볼릭 링크/특수 파일은 허용되지 않습니다.');
    }
    const hostOs = (versionMadeBy >>> 8) & 0xff;
    if ([0, 10, 11, 14].includes(hostOs) && (attributes & 0x0400) !== 0) {
      throw new Error('ZIP의 심볼릭 링크/특수 파일은 허용되지 않습니다.');
    }

    const rawName = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const name = validateArchiveEntryName(rawName);
    const directory = rawName.endsWith('/') || rawName.endsWith('\\') || unixType === 0x4000;
    if (name && names.has(name.toLocaleLowerCase('en-US'))) {
      throw new Error(`ZIP에 중복 경로가 있습니다: ${name}`);
    }
    if (name) names.add(name.toLocaleLowerCase('en-US'));
    if (limits.maxEntryBytes !== undefined && size > limits.maxEntryBytes) {
      throw new Error(`ZIP 항목 크기가 허용 범위를 넘습니다: ${name}`);
    }
    if (method === 0 && compressed !== size) {
      throw new Error('ZIP 비압축 항목 크기가 일치하지 않습니다.');
    }
    total += size;
    if (total > limits.maxUnpackedBytes) {
      throw new Error('압축 해제 용량이 허용 범위를 넘습니다.');
    }
    if (method === 8) {
      if (size > 1024 * 1024 && size > Math.max(1, compressed) * maxRatio) {
        throw new Error('ZIP 압축 비율이 비정상적으로 높아 차단되었습니다.');
      }
      totalDeflatedUnpacked += size;
      totalDeflatedCompressed += compressed;
    }

    if (local + 30 > cdStart || buffer.readUInt32LE(local) !== 0x04034b50) {
      throw new Error('잘못된 ZIP 로컬 헤더입니다.');
    }
    const localFlags = buffer.readUInt16LE(local + 6);
    const localMethod = buffer.readUInt16LE(local + 8);
    const localNameLength = buffer.readUInt16LE(local + 26);
    const localExtra = buffer.readUInt16LE(local + 28);
    const start = local + 30 + localNameLength + localExtra;
    if (start > cdStart || start + compressed > cdStart || localMethod !== method || localFlags !== flags) {
      throw new Error('ZIP 항목 경계 또는 헤더가 일치하지 않습니다.');
    }
    if ((flags & 0x08) === 0) {
      const localCrc = buffer.readUInt32LE(local + 14);
      const localCompressed = buffer.readUInt32LE(local + 18);
      const localSize = buffer.readUInt32LE(local + 22);
      if (localCrc !== expectedCrc || localCompressed !== compressed || localSize !== size) {
        throw new Error('ZIP 로컬 헤더 크기 또는 CRC가 중앙 디렉터리와 일치하지 않습니다.');
      }
    }
    if (buffer.subarray(local + 30, local + 30 + localNameLength).toString('utf8') !== rawName) {
      throw new Error('ZIP 항목 이름이 일치하지 않습니다.');
    }

    descriptors.push({ name, localStart: local, start, end: start + compressed, size, method, crc: expectedCrc, directory });
    offset = end;
  }
  if (offset !== cdStart + cdSize) {
    throw new Error('지원하지 않는 ZIP 디렉터리 확장입니다.');
  }
  if (totalDeflatedUnpacked > 10 * 1024 * 1024 && totalDeflatedUnpacked > Math.max(1, totalDeflatedCompressed) * maxRatio) {
    throw new Error('ZIP 전체 압축 비율이 비정상적으로 높아 차단되었습니다.');
  }

  const ordered = [...descriptors].sort((a, b) => a.localStart - b.localStart);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i - 1]!.end > ordered[i]!.localStart) {
      throw new Error('ZIP 항목 영역이 겹쳐 있습니다.');
    }
  }

  const files = new Map<string, Buffer>();
  for (const item of descriptors) {
    if (item.directory || !item.name) {
      if (item.size !== 0) throw new Error('디렉터리에 파일 데이터가 있습니다.');
      continue;
    }
    const compressedSlice = buffer.subarray(item.start, item.end);
    const output = item.method === 0
      ? Buffer.from(compressedSlice)
      : inflateRawSync(compressedSlice, { maxOutputLength: Math.max(1, item.size) });
    if (output.length !== item.size || crc32(output) !== item.crc) {
      throw new Error(`ZIP 데이터가 손상되었습니다: ${item.name}`);
    }
    files.set(item.name, output);
  }
  return files;
}
