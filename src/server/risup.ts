import { createDecipheriv, createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateSync } from 'node:zlib';
import type { RisuPromptBlock, RisuPromptPreset, RisuToggleControl } from '../shared/types.js';
import { id, now } from './store.js';

export const BUILTIN_RISU_PRESET_ID = 'builtin-nyoru-studio';
const PRESETS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..', 'presets');

/** Standard RisuAI static 256-byte RPack decode map. */
const RPACK_DECODE_MAP = Buffer.from(
  '2cf7848bc965fbb69faeb3032d0169741fe4a3ecee5c3421934a0f6ae262029e2' +
  '29cfd3cfc71c7c6ad596705706d8a4412fa24865fafd17a47cefe5063dd51066' +
  'f18e052a8099d56734cb8536cc3a00e19cf3e0d7e07326846ea48f9992eaba44' +
  '9205e5535380cbcd3b1581679280a1ae1f2cdc439dba2ba6072767d95ef7fc8c' +
  '0de3794bfb51481922545ace7f566a72b365ac113e34b3ae88d831b7c27b09a4' +
  '2eb87aadc548e7826d25729d4b7f82f8f8975f04177c21effd81511e5049717f' +
  '331d09b00d7cab44f2a3bd9b26bda5da13f3061bd913d4ee6dfbe4d828c1d231' +
  '09864f485337b9043bba988f1d6a51cf6cc6eb95b0b96edd5e9c5cb08a68040',
  'hex',
);

const RISU_PRESET_KEY = createHash('sha256').update('risupreset').digest();
const MAX_RISUP_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_RISUP_UNPACKED_BYTES = 32 * 1024 * 1024;
const MAX_MSGPACK_DEPTH = 64;
const MAX_MSGPACK_COLLECTION = 200_000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeVarKey(key: string): boolean {
  return key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

function createSafeVarStore(initial?: Record<string, string>): Record<string, string> {
  const store = Object.create(null) as Record<string, string>;
  if (initial) {
    for (const [k, v] of Object.entries(initial)) {
      if (isSafeVarKey(k)) store[k] = v;
    }
  }
  return store;
}

function decodeRPack(input: Buffer): Buffer {
  const out = Buffer.allocUnsafe(input.length);
  for (let i = 0; i < input.length; i++) out[i] = RPACK_DECODE_MAP[input[i]!]!;
  return out;
}

/** Minimal zero-dependency MessagePack decoder supporting RisuAI preset structures. */
function decodeMsgpack(buf: Buffer): unknown {
  let offset = 0;
  function ensure(n: number) {
    if (n < 0 || offset + n > buf.length) throw new Error('잘못된 MessagePack 데이터입니다.');
  }
  function read(depth = 0): unknown {
    if (depth > MAX_MSGPACK_DEPTH) throw new Error('MessagePack 중첩 깊이가 너무 깊습니다.');
    ensure(1);
    const t = buf[offset++]!;
    if (t <= 0x7f) return t;
    if (t >= 0xe0) return t - 256;
    if ((t & 0xf0) === 0x80) return readMap(t & 0x0f, depth);
    if ((t & 0xf0) === 0x90) return readArray(t & 0x0f, depth);
    if ((t & 0xe0) === 0xa0) return readString(t & 0x1f);
    switch (t) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: { ensure(1); return readBin(buf[offset++]!); }
      case 0xc5: { ensure(2); const n = buf.readUInt16BE(offset); offset += 2; return readBin(n); }
      case 0xc6: { ensure(4); const n = buf.readUInt32BE(offset); offset += 4; return readBin(n); }
      case 0xca: { ensure(4); const v = buf.readFloatBE(offset); offset += 4; return v; }
      case 0xcb: { ensure(8); const v = buf.readDoubleBE(offset); offset += 8; return v; }
      case 0xcc: { ensure(1); return buf[offset++]!; }
      case 0xcd: { ensure(2); const v = buf.readUInt16BE(offset); offset += 2; return v; }
      case 0xce: { ensure(4); const v = buf.readUInt32BE(offset); offset += 4; return v; }
      case 0xcf: { ensure(8); const v = Number(buf.readBigUInt64BE(offset)); offset += 8; return v; }
      case 0xd0: { ensure(1); return buf.readInt8(offset++); }
      case 0xd1: { ensure(2); const v = buf.readInt16BE(offset); offset += 2; return v; }
      case 0xd2: { ensure(4); const v = buf.readInt32BE(offset); offset += 4; return v; }
      case 0xd3: { ensure(8); const v = Number(buf.readBigInt64BE(offset)); offset += 8; return v; }
      case 0xd9: { ensure(1); return readString(buf[offset++]!); }
      case 0xda: { ensure(2); const n = buf.readUInt16BE(offset); offset += 2; return readString(n); }
      case 0xdb: { ensure(4); const n = buf.readUInt32BE(offset); offset += 4; return readString(n); }
      case 0xdc: { ensure(2); const n = buf.readUInt16BE(offset); offset += 2; return readArray(n, depth); }
      case 0xdd: { ensure(4); const n = buf.readUInt32BE(offset); offset += 4; return readArray(n, depth); }
      case 0xde: { ensure(2); const n = buf.readUInt16BE(offset); offset += 2; return readMap(n, depth); }
      case 0xdf: { ensure(4); const n = buf.readUInt32BE(offset); offset += 4; return readMap(n, depth); }
      default: throw new Error(`지원하지 않는 MessagePack 태그입니다 (0x${t.toString(16)})`);
    }
  }
  function readBin(len: number): Buffer {
    ensure(len);
    const slice = buf.subarray(offset, offset + len);
    offset += len;
    return slice;
  }
  function readString(len: number): string {
    ensure(len);
    const s = buf.subarray(offset, offset + len).toString('utf8');
    offset += len;
    return s;
  }
  function readArray(len: number, depth: number): unknown[] {
    if (len > MAX_MSGPACK_COLLECTION || len > buf.length - offset) {
      throw new Error('MessagePack 배열 크기가 허용 범위를 초과했습니다.');
    }
    const arr: unknown[] = [];
    for (let i = 0; i < len; i++) arr.push(read(depth + 1));
    return arr;
  }
  function readMap(len: number, depth: number): Record<string, unknown> {
    if (len > MAX_MSGPACK_COLLECTION || len * 2 > buf.length - offset) {
      throw new Error('MessagePack 맵 크기가 허용 범위를 초과했습니다.');
    }
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < len; i++) {
      const k = String(read(depth + 1));
      const v = read(depth + 1);
      if (!FORBIDDEN_KEYS.has(k)) {
        Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
      }
    }
    return obj;
  }
  return read(0);
}

function decryptRisuPresetBuffer(enc: Buffer): Buffer {
  if (enc.length < 17) throw new Error('암호화된 프리셋 데이터가 손상되었습니다.');
  const tag = enc.subarray(enc.length - 16);
  const ct = enc.subarray(0, enc.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', RISU_PRESET_KEY, Buffer.alloc(12, 0));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function decodeRawRisuPresetObject(buffer: Buffer): Record<string, unknown> {
  if (buffer.length > MAX_RISUP_INPUT_BYTES) {
    throw new Error('RisuAI 프리셋 파일 크기는 16MB 이하여야 합니다.');
  }
  // 1. Plain JSON preset
  const trimmed = buffer.toString('utf8').trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch { /* fall through to binary formats */ }
  }

  // 2. Try RPack -> gunzip/inflate -> msgpack (.risup)
  const candidates: Buffer[] = [];
  const rpacked = decodeRPack(buffer);
  for (const src of [rpacked, buffer]) {
    if (src.length >= 2 && src[0] === 0x1f && src[1] === 0x8b) {
      try { candidates.push(gunzipSync(src, { maxOutputLength: MAX_RISUP_UNPACKED_BYTES })); } catch { /* ignore */ }
    }
    try { candidates.push(inflateSync(src, { maxOutputLength: MAX_RISUP_UNPACKED_BYTES })); } catch { /* ignore */ }
    candidates.push(src);
  }

  for (const cand of candidates) {
    try {
      const decoded = decodeMsgpack(cand);
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) continue;
      const obj = decoded as Record<string, unknown>;
      if (obj.preset && Buffer.isBuffer(obj.preset)) {
        const decrypted = decryptRisuPresetBuffer(obj.preset);
        const inner = decodeMsgpack(decrypted);
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
          return inner as Record<string, unknown>;
        }
      }
      if (obj.pres && Buffer.isBuffer(obj.pres)) {
        const decrypted = decryptRisuPresetBuffer(obj.pres);
        const inner = decodeMsgpack(decrypted);
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
          return inner as Record<string, unknown>;
        }
      }
      if ('promptTemplate' in obj || 'mainPrompt' in obj || 'customPromptTemplateToggle' in obj) {
        return obj;
      }
    } catch { /* try next candidate */ }
  }
  throw new Error('올바른 RisuAI 프리셋(.risup / .risupreset / .json) 파일이 아닙니다.');
}

export function parseToggleDefinitions(raw: string): RisuToggleControl[] {
  const controls: RisuToggleControl[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === '==groupEnd' || line.startsWith('==groupEnd')) {
      controls.push({ kind: 'groupEnd' });
      continue;
    }
    const parts = line.split('=');
    const key = (parts[0] ?? '').trim();
    const label = (parts[1] ?? '').trim();
    const type = (parts[2] ?? '').trim();
    const extra = parts.slice(3).join('=').trim();

    if (type === 'group') {
      controls.push({ kind: 'group', label: label || key || '그룹' });
    } else if (type === 'divider') {
      controls.push({ kind: 'divider', label: label || key || '' });
    } else if (type === 'select' && key) {
      const options = extra.split(',').map(s => s.trim());
      controls.push({ kind: 'select', key, label: label || key, options: options.length ? options : ['0', '1'] });
    } else if (type === 'text' && key) {
      controls.push({ kind: 'text', key, label: label || key });
    } else if (key) {
      controls.push({ kind: 'boolean', key, label: label || key });
    }
  }
  return controls;
}

export function parseRisuPresetFile(filename: string, buffer: Buffer): RisuPromptPreset {
  const rawObj = decodeRawRisuPresetObject(buffer);
  const fallbackName = filename.replace(/\.(risup|risupreset|json)$/i, '').trim() || 'RisuAI 프리셋';
  const name = typeof rawObj.name === 'string' && rawObj.name.trim() ? rawObj.name.trim() : fallbackName;

  const controls = parseToggleDefinitions(String(rawObj.customPromptTemplateToggle ?? ''));
  const variables: Record<string, string> = {};
  for (const ctrl of controls) {
    if ((ctrl.kind === 'boolean' || ctrl.kind === 'select') && isSafeVarKey(`toggle_${ctrl.key}`)) variables[`toggle_${ctrl.key}`] = '0';
    else if (ctrl.kind === 'text' && isSafeVarKey(`toggle_${ctrl.key}`)) variables[`toggle_${ctrl.key}`] = '';
  }
  // Merge templateDefaultVariables (key=value lines)
  const defVars = String(rawObj.templateDefaultVariables ?? '');
  for (const line of defVars.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (isSafeVarKey(k)) variables[k] = v;
  }

  let blocks: RisuPromptBlock[] = [];
  if (Array.isArray(rawObj.promptTemplate) && rawObj.promptTemplate.length > 0) {
    blocks = rawObj.promptTemplate
      .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
      .map(item => ({
        type: typeof item.type === 'string' ? item.type : 'plain',
        role: typeof item.role === 'string' ? item.role : undefined,
        name: typeof item.name === 'string' ? item.name : undefined,
        text: typeof item.text === 'string' ? item.text : '',
      }));
  } else {
    const fallbackTexts: Array<[string, string]> = [
      ['mainPrompt', 'Main Prompt'],
      ['globalNote', 'Global Note'],
      ['jailbreak', 'Jailbreak'],
    ];
    for (const [field, label] of fallbackTexts) {
      const val = typeof rawObj[field] === 'string' ? rawObj[field] : '';
      if (val.trim()) blocks.push({ type: 'plain', role: 'system', name: label, text: val });
    }
  }

  const ts = now();
  return {
    id: id(),
    name,
    sourceFilename: filename,
    enabled: false,
    controls,
    variables,
    blocks,
    createdAt: ts,
    updatedAt: ts,
  };
}

/** Safe expression evaluator for RisuAI `{{? expr}}` (no eval/Function). */
function evalQuestionExpr(expr: string): string {
  const tokens: Array<{ type: 'num' | 'str' | 'op' | 'lp' | 'rp'; val: string }> = [];
  let i = 0;
  const s = expr.trim();
  while (i < s.length) {
    if (/\s/.test(s[i]!)) { i++; continue; }
    if (s[i] === '(') { tokens.push({ type: 'lp', val: '(' }); i++; continue; }
    if (s[i] === ')') { tokens.push({ type: 'rp', val: ')' }); i++; continue; }
    const two = s.slice(i, i + 2);
    if (['==', '!=', '>=', '<=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'op', val: two }); i += 2; continue;
    }
    if (['>', '<', '!', '+', '-', '*', '/'].includes(s[i]!)) {
      tokens.push({ type: 'op', val: s[i]! }); i++; continue;
    }
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i++]!;
      let str = '';
      while (i < s.length && s[i] !== q) str += s[i++];
      if (s[i] === q) i++;
      tokens.push({ type: 'str', val: str });
      continue;
    }
    let word = '';
    while (i < s.length && !/[\s()=!<>+\-*/&|]/.test(s[i]!)) word += s[i++];
    if (!word) { i++; continue; }
    if (/^-?\d+(?:\.\d+)?$/.test(word)) tokens.push({ type: 'num', val: word });
    else if (word === 'true') tokens.push({ type: 'num', val: '1' });
    else if (word === 'false' || word === 'null') tokens.push({ type: 'num', val: '0' });
    else tokens.push({ type: 'str', val: word });
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];
  const toBool = (v: number | string) => (typeof v === 'number' ? v !== 0 && !Number.isNaN(v) : v !== '' && v !== '0' && v.toLowerCase() !== 'false');
  const toNum = (v: number | string) => (typeof v === 'number' ? v : Number(v));

  function parseOr(): number | string {
    let left = parseAnd();
    while (peek()?.type === 'op' && peek()!.val === '||') {
      consume();
      const right = parseAnd();
      left = toBool(left) || toBool(right) ? 1 : 0;
    }
    return left;
  }
  function parseAnd(): number | string {
    let left = parseCmp();
    while (peek()?.type === 'op' && peek()!.val === '&&') {
      consume();
      const right = parseCmp();
      left = toBool(left) && toBool(right) ? 1 : 0;
    }
    return left;
  }
  function parseCmp(): number | string {
    let left = parseAdd();
    while (peek()?.type === 'op' && ['==', '!=', '>', '<', '>=', '<='].includes(peek()!.val)) {
      const op = consume()!.val;
      const right = parseAdd();
      const ln = toNum(left), rn = toNum(right);
      const bothNum = !Number.isNaN(ln) && !Number.isNaN(rn) && String(left).trim() !== '' && String(right).trim() !== '';
      if (op === '==') left = (bothNum ? ln === rn : String(left) === String(right)) ? 1 : 0;
      else if (op === '!=') left = (bothNum ? ln !== rn : String(left) !== String(right)) ? 1 : 0;
      else if (op === '>') left = ln > rn ? 1 : 0;
      else if (op === '<') left = ln < rn ? 1 : 0;
      else if (op === '>=') left = ln >= rn ? 1 : 0;
      else if (op === '<=') left = ln <= rn ? 1 : 0;
    }
    return left;
  }
  function parseAdd(): number | string {
    let left = parseMul();
    while (peek()?.type === 'op' && (peek()!.val === '+' || peek()!.val === '-')) {
      const op = consume()!.val;
      const right = parseMul();
      left = op === '+' ? toNum(left) + toNum(right) : toNum(left) - toNum(right);
    }
    return left;
  }
  function parseMul(): number | string {
    let left = parseUnary();
    while (peek()?.type === 'op' && (peek()!.val === '*' || peek()!.val === '/')) {
      const op = consume()!.val;
      const right = parseUnary();
      left = op === '*' ? toNum(left) * toNum(right) : (toNum(right) === 0 ? 0 : toNum(left) / toNum(right));
    }
    return left;
  }
  function parseUnary(): number | string {
    if (peek()?.type === 'op' && peek()!.val === '!') { consume(); return toBool(parseUnary()) ? 0 : 1; }
    if (peek()?.type === 'op' && peek()!.val === '-') { consume(); return -toNum(parseUnary()); }
    if (peek()?.type === 'lp') {
      consume();
      const val = parseOr();
      if (peek()?.type === 'rp') consume();
      return val;
    }
    const tok = consume();
    if (!tok) return 0;
    return tok.type === 'num' ? Number(tok.val) : tok.val;
  }

  try {
    const result = parseOr();
    return typeof result === 'number' && Number.isNaN(result) ? '0' : String(result);
  } catch {
    return '0';
  }
}

function isTruthyCbs(val: string): boolean {
  const t = val.trim().toLowerCase();
  return t !== '' && t !== '0' && t !== 'false' && t !== 'null' && t !== 'undefined';
}

function evalWhenCondition(header: string, vars: Record<string, string>): boolean {
  // Header is after `#when` — e.g. `::keep::1` or `::toggle::OOC` or `::tis::langg::0` or `::not::...`
  const trimmed = header.trim();
  if (!trimmed) return false;
  const body = trimmed.startsWith('::') ? trimmed.slice(2) : trimmed;
  const rawParts = body.split('::').map(p => p.trim());
  while (rawParts.length && (rawParts[0] === 'keep' || rawParts[0] === 'legacy')) rawParts.shift();
  if (!rawParts.length) return false;

  const evalSingle = (parts: string[]): boolean => {
    const p = [...parts];
    while (p.length && (p[0] === 'keep' || p[0] === 'legacy')) p.shift();
    if (!p.length) return false;
    if (p[0] === 'not') return !evalSingle(p.slice(1));
    if (p[0] === 'toggle') {
      const k = `toggle_${p[1] ?? ''}`;
      return isTruthyCbs(isSafeVarKey(k) && Object.hasOwn(vars, k) ? vars[k]! : '0');
    }
    if (p[0] === 'tis') {
      const k = `toggle_${p[1] ?? ''}`;
      return (isSafeVarKey(k) && Object.hasOwn(vars, k) ? vars[k]! : '0') === (p[2] ?? '');
    }
    if (p[0] === 'tisnot') {
      const k = `toggle_${p[1] ?? ''}`;
      return (isSafeVarKey(k) && Object.hasOwn(vars, k) ? vars[k]! : '0') !== (p[2] ?? '');
    }
    if (p[0] === 'var') {
      const k = p[1] ?? '';
      return isTruthyCbs(isSafeVarKey(k) && Object.hasOwn(vars, k) ? vars[k]! : '');
    }
    if (p[0] === 'vis') {
      const k = p[1] ?? '';
      return (isSafeVarKey(k) && Object.hasOwn(vars, k) ? vars[k]! : '') === (p[2] ?? '');
    }
    if (p[0] === 'visnot') {
      const k = p[1] ?? '';
      return (isSafeVarKey(k) && Object.hasOwn(vars, k) ? vars[k]! : '') !== (p[2] ?? '');
    }
    if (p.length >= 3 && p[1] === 'is') return p[0] === p[2];
    if (p.length >= 3 && p[1] === 'isnot') return p[0] !== p[2];
    return isTruthyCbs(p[0]!);
  };

  const findLogicOp = (parts: string[], op: 'or' | 'and'): number => {
    let i = 0;
    while (i < parts.length) {
      if (i > 0 && parts[i] === op) return i;
      const cur = parts[i];
      if (cur === 'keep' || cur === 'legacy' || cur === 'not') { i += 1; continue; }
      if (cur === 'toggle' || cur === 'var') { i += 2; continue; }
      if (cur === 'tis' || cur === 'tisnot' || cur === 'vis' || cur === 'visnot') { i += 3; continue; }
      if (i + 2 < parts.length && (parts[i + 1] === 'is' || parts[i + 1] === 'isnot')) { i += 3; continue; }
      i += 1;
    }
    return -1;
  };

  const evalChain = (parts: string[]): boolean => {
    const orIdx = findLogicOp(parts, 'or');
    if (orIdx > 0) return evalChain(parts.slice(0, orIdx)) || evalChain(parts.slice(orIdx + 1));
    const andIdx = findLogicOp(parts, 'and');
    if (andIdx > 0) return evalSingle(parts.slice(0, andIdx)) && evalChain(parts.slice(andIdx + 1));
    return evalSingle(parts);
  };

  return evalChain(rawParts);
}

/** Evaluate RisuAI CBS (Curly Braced Syntax) macros inside a prompt template block. */
export function evaluateCbs(
  template: string,
  variables: Record<string, string>,
  ctx: { char?: string; user?: string; userInput?: string } = {},
  sharedState?: { vars: Record<string, string>; tempVars: Record<string, string> },
): string {
  const vars: Record<string, string> = sharedState ? sharedState.vars : createSafeVarStore(variables);
  const tempVars: Record<string, string> = sharedState ? sharedState.tempVars : createSafeVarStore();

  function evalInlineMacro(inner: string): string {
    const trimmed = inner.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('//')) return '';
    if (trimmed === 'char') return ctx.char ?? 'Character';
    if (trimmed === 'user') return ctx.user ?? 'User';
    if (trimmed === 'user_input') return ctx.userInput ?? '';
    if (trimmed.startsWith('?')) return evalQuestionExpr(trimmed.slice(1));

    const parts = trimmed.split('::');
    const cmd = (parts[0] ?? '').trim().toLowerCase();
    switch (cmd) {
      case 'getglobalvar': {
        const key = (parts[1] ?? '').trim();
        return (isSafeVarKey(key) && Object.hasOwn(vars, key) ? vars[key] : undefined) ?? (key.startsWith('toggle_') ? '0' : '');
      }
      case 'getvar': {
        const key = (parts[1] ?? '').trim();
        return isSafeVarKey(key) && Object.hasOwn(vars, key) ? vars[key]! : '';
      }
      case 'setvar': {
        const key = (parts[1] ?? '').trim();
        if (isSafeVarKey(key)) vars[key] = parts.slice(2).join('::');
        return '';
      }
      case 'gettempvar': {
        const key = (parts[1] ?? '').trim();
        return isSafeVarKey(key) && Object.hasOwn(tempVars, key) ? tempVars[key]! : '';
      }
      case 'settempvar': {
        const key = (parts[1] ?? '').trim();
        if (isSafeVarKey(key)) tempVars[key] = parts.slice(2).join('::');
        return '';
      }
      case 'equal':
        return (parts[1] ?? '').trim() === (parts[2] ?? '').trim() ? '1' : '0';
      case 'notequal':
      case 'not_equal':
        return (parts[1] ?? '').trim() !== (parts[2] ?? '').trim() ? '1' : '0';
      case 'and':
        return isTruthyCbs(parts[1] ?? '') && isTruthyCbs(parts[2] ?? '') ? '1' : '0';
      case 'or':
        return isTruthyCbs(parts[1] ?? '') || isTruthyCbs(parts[2] ?? '') ? '1' : '0';
      case 'not':
        return isTruthyCbs(parts[1] ?? '') ? '0' : '1';
      case 'length':
        return String((parts.slice(1).join('::')).length);
      case 'slot':
        return '';
      default:
        return '';
    }
  }

  function processText(input: string, depth = 0): string {
    if (depth > 25 || !input.includes('{{')) return input;
    let out = '';
    let i = 0;
    while (i < input.length) {
      const open = input.indexOf('{{', i);
      if (open === -1) { out += input.slice(i); break; }
      out += input.slice(i, open);

      // Find matching `}}` for this tag (allowing nested `{{...}}` inside the tag header!)
      let j = open + 2;
      let braceDepth = 1;
      while (j < input.length && braceDepth > 0) {
        if (input[j] === '{' && input[j + 1] === '{') { braceDepth++; j += 2; continue; }
        if (input[j] === '}' && input[j + 1] === '}') { braceDepth--; if (braceDepth === 0) break; j += 2; continue; }
        j++;
      }
      if (braceDepth !== 0) { out += input.slice(open); break; }

      const rawTag = input.slice(open + 2, j);
      const afterTag = j + 2;
      const trimmedTag = rawTag.trim();

      // Block macros: #if, #if_pure, #when
      const isIf = /^#if(?:_pure)?(?:\s|$)/i.test(trimmedTag);
      const isWhen = /^#when(?:\s|::|$)/i.test(trimmedTag);
      if (isIf || isWhen) {
        const closeKind = isWhen ? 'when' : 'if';
        const { trueBranch, falseBranch, endPos } = findBlockEnd(input, afterTag, closeKind);
        const condRaw = isWhen
          ? trimmedTag.replace(/^#when/i, '')
          : trimmedTag.replace(/^#if(?:_pure)?/i, '').trim();
        const condEval = processText(condRaw, depth + 1);
        const pass = isWhen ? evalWhenCondition(condEval, vars) : isTruthyCbs(condEval);
        out += processText(pass ? trueBranch : falseBranch, depth + 1);
        i = endPos;
        continue;
      }

      // Inline macro (first evaluate any nested `{{...}}` inside rawTag)
      const resolvedInner = rawTag.includes('{{') ? processText(rawTag, depth + 1) : rawTag;
      out += evalInlineMacro(resolvedInner);
      i = afterTag;
    }
    return out;
  }

  function findBlockEnd(src: string, start: number, kind: 'if' | 'when'): { trueBranch: string; falseBranch: string; endPos: number } {
    let idx = start;
    const stack: Array<'if' | 'when'> = [kind];
    let elseStart = -1;
    let elseEnd = -1;
    while (idx < src.length) {
      const open = src.indexOf('{{', idx);
      if (open === -1) break;
      let j = open + 2;
      let bDepth = 1;
      while (j < src.length && bDepth > 0) {
        if (src[j] === '{' && src[j + 1] === '{') { bDepth++; j += 2; continue; }
        if (src[j] === '}' && src[j + 1] === '}') { bDepth--; if (bDepth === 0) break; j += 2; continue; }
        j++;
      }
      if (bDepth !== 0) break;
      const tag = src.slice(open + 2, j).trim();
      const nextPos = j + 2;
      if (/^#if(?:_pure)?(?:\s|$)/i.test(tag)) {
        stack.push('if');
      } else if (/^#when(?:\s|::|$)/i.test(tag)) {
        stack.push('when');
      } else if (/^\/if$/i.test(tag)) {
        if (stack[stack.length - 1] === 'if') stack.pop();
      } else if (/^\/when$/i.test(tag)) {
        if (stack[stack.length - 1] === 'when') stack.pop();
      } else if (tag === '/') {
        stack.pop();
      } else if (stack.length === 1 && /^:else$/i.test(tag) && elseStart === -1) {
        elseStart = open;
        elseEnd = nextPos;
      }
      if (stack.length === 0) {
        if (elseStart !== -1) {
          return { trueBranch: src.slice(start, elseStart), falseBranch: src.slice(elseEnd, open), endPos: nextPos };
        }
        return { trueBranch: src.slice(start, open), falseBranch: '', endPos: nextPos };
      }
      idx = nextPos;
    }
    return { trueBranch: src.slice(start), falseBranch: '', endPos: src.length };
  }

  return processText(template, 0).replace(/\n{3,}/g, '\n\n').trim();
}

export interface RisuStructuredMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

function normalizeBlockRole(raw?: string): 'system' | 'user' | 'assistant' {
  const r = (raw ?? '').toLowerCase();
  if (r === 'user') return 'user';
  if (r === 'assistant' || r === 'bot' || r === 'model' || r === 'char') return 'assistant';
  return 'system';
}

function mergeAdjacentMessages(items: RisuStructuredMessage[]): RisuStructuredMessage[] {
  const out: RisuStructuredMessage[] = [];
  for (const item of items) {
    const content = item.content.trim();
    if (!content) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === item.role) {
      prev.content = `${prev.content}\n\n${content}`;
    } else {
      out.push({ role: item.role, content });
    }
  }
  return out;
}

/**
 * Render a RisuAI preset preserving each block's exact role (system/user/assistant)
 * and exact placement relative to the `chat` placeholder (beforeChat vs afterChat),
 * closely matching RisuAI's native multi-message prompt template layout.
 */
export function renderRisuPresetMessages(
  preset: RisuPromptPreset,
  ctx: { char?: string; user?: string; userInput?: string } = {},
) {
  const rawBefore: RisuStructuredMessage[] = [];
  const rawAfter: RisuStructuredMessage[] = [];
  let seenChat = false;
  let activeBlockCount = 0;
  let totalBlockCount = 0;
  const sharedState = { vars: createSafeVarStore(preset.variables), tempVars: createSafeVarStore() };

  for (const block of preset.blocks) {
    if (block.type === 'chat') {
      seenChat = true;
      continue;
    }
    if (block.type !== 'plain' || !block.text?.trim()) continue;
    // Skip pure {{user_input}} placeholder blocks since real conversation turns already sit at the `chat` slot
    if (/^\{\{\s*user_input\s*\}\}$/i.test(block.text.trim())) continue;
    totalBlockCount++;
    const evaluated = evaluateCbs(block.text, preset.variables, ctx, sharedState);
    if (!evaluated) continue;
    activeBlockCount++;
    const entry: RisuStructuredMessage = { role: normalizeBlockRole(block.role), content: evaluated };
    if (seenChat) rawAfter.push(entry);
    else rawBefore.push(entry);
  }

  const beforeChat = mergeAdjacentMessages(rawBefore);
  const afterChat = mergeAdjacentMessages(rawAfter);
  const rendered = [...beforeChat, ...afterChat].map(m => `[${m.role}]\n${m.content}`).join('\n\n');
  return {
    beforeChat,
    afterChat,
    rendered,
    activeBlockCount,
    totalBlockCount,
    charCount: rendered.length,
  };
}

export function renderRisuPresetPrompt(
  preset: RisuPromptPreset,
  ctx: { char?: string; user?: string; userInput?: string } = {},
) {
  return renderRisuPresetMessages(preset, ctx);
}

export function loadBuiltinRisuPreset(): RisuPromptPreset | null {
  const filePath = path.join(PRESETS_ROOT, 'Nyoru-Studio-preset.risup');
  if (!existsSync(filePath)) return null;
  try {
    const parsed = parseRisuPresetFile('Nyoru Studio_preset.risup', readFileSync(filePath));
    return {
      ...parsed,
      id: BUILTIN_RISU_PRESET_ID,
      name: parsed.name || 'Nyoru Studio (기본 내장)',
      builtin: true,
      enabled: false,
    };
  } catch (err) {
    console.warn('[risup] 기본 내장 프리셋 로드 실패:', err);
    return null;
  }
}
