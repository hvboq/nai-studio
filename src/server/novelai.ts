import sharp from 'sharp';
import type { Model, ReferenceMode, Settings } from '../shared/types.js';
import { readSafeZip } from './zip-safety.js';

/**
 * Protocol: https://image.novelai.net/docs/doc.json
 * Capabilities/cost: https://docs.novelai.net/en/image/precisereference/ and /en/faq/
 * Model IDs, params versions, tier 3, V4.5/V5 Precise Reference (including V5 outfit/costume,
 * preferSameOutfit captions, strength 0..5, secondary=0, and 97-bucket crop sizing) cross-checked
 * against official NovelAI docs and SDStudio:
 * https://github.com/Dd154663/SDStudio/blob/main/src/renderer/backends/genVendors/nai.ts
 * https://github.com/Dd154663/SDStudio/blob/main/src/renderer/backends/genVendors/naiReference.ts
 * https://github.com/Dd154663/SDStudio/blob/main/src/renderer/backends/genVendors/naiModelCapabilities.ts
 * No authenticated provider request was made when implementing this adapter.
 */
const API = 'https://image.novelai.net';
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 48 * 1024 * 1024;
const FREE_PIXEL_LIMIT = 1024 * 1024;
export const OPUS_TIER = 3;
export const MODEL_IDS: Readonly<Record<Model, string>> = {
  'v4.5-full': 'nai-diffusion-4-5-full',
  'v4.5-curated': 'nai-diffusion-4-5-curated',
  'v5-full': 'nai-diffusion-5-full',
  'v5-curated': 'nai-diffusion-5-curated',
};
const SAMPLERS = new Set([
  'k_euler_ancestral', 'k_euler', 'k_dpmpp_2s_ancestral',
  'k_dpmpp_2m', 'k_dpmpp_sde', 'k_dpmpp_2m_sde', 'ddim_v3',
]);

export type NovelAIErrorKind = 'auth' | 'quota' | 'rate_limit' | 'server' | 'uncertain' | 'invalid';
export class NovelAIError extends Error {
  constructor(public readonly kind: NovelAIErrorKind, message: string, public readonly status?: number) {
    super(message);
    this.name = 'NovelAIError';
  }
}

export interface GenerationReference {
  data: Buffer;
  strength: number;
  fidelity: number;
  mode: ReferenceMode;
  preferSameOutfit?: boolean;
}
export interface PayloadInput {
  settings: Settings;
  prompt: string;
  negativePrompt: string;
  seed: number;
  references: GenerationReference[];
}
export interface NovelAIPayload {
  input: string;
  model: string;
  action: 'generate';
  parameters: Record<string, unknown>;
  use_new_shared_trial?: boolean;
}
export interface SubscriptionStatus {
  active: boolean;
  tier: number | null;
  /** Available usage percent, including an explicitly reported purchased boost. */
  quota: number | null;
  unavailable: boolean;
  anlas: number | null;
}

const REFERENCE_CANVASES = [[1024, 1536], [1472, 1472], [1536, 1024]] as const;
export const NAI_V5_REFERENCE_BUCKETS: ReadonlyArray<readonly [number, number]> = [
  [256, 4096], [256, 4032], [256, 3968], [256, 3904], [256, 3840], [256, 3776], [256, 3712], [256, 3648],
  [256, 3584], [256, 3520], [256, 3456], [256, 3392], [256, 3328], [320, 3264], [320, 3200], [320, 3136],
  [320, 3072], [320, 3008], [320, 2944], [320, 2880], [320, 2816], [320, 2752], [384, 2688], [384, 2624],
  [384, 2560], [384, 2496], [384, 2432], [384, 2368], [448, 2304], [448, 2240], [448, 2176], [448, 2112],
  [512, 2048], [512, 1984], [512, 1920], [512, 1856], [576, 1792], [576, 1728], [576, 1664], [640, 1600],
  [640, 1536], [704, 1472], [704, 1408], [768, 1344], [768, 1280], [832, 1216], [896, 1152], [960, 1088],
  [1024, 1024], [1088, 960], [1152, 896], [1216, 832], [1280, 768], [1344, 768], [1408, 704], [1472, 704],
  [1536, 640], [1600, 640], [1664, 576], [1728, 576], [1792, 576], [1856, 512], [1920, 512], [1984, 512],
  [2048, 512], [2112, 448], [2176, 448], [2240, 448], [2304, 448], [2368, 384], [2432, 384], [2496, 384],
  [2560, 384], [2624, 384], [2688, 384], [2752, 320], [2816, 320], [2880, 320], [2944, 320], [3008, 320],
  [3072, 320], [3136, 320], [3200, 320], [3264, 320], [3328, 256], [3392, 256], [3456, 256], [3520, 256],
  [3584, 256], [3648, 256], [3712, 256], [3776, 256], [3840, 256], [3904, 256], [3968, 256], [4032, 256],
  [4096, 256],
];

export function modelSupportsReferences(model: Model): boolean {
  return Object.hasOwn(MODEL_IDS, model);
}
export function modelSupportsTransparency(model: Model): boolean {
  return model === 'v5-full' || model === 'v5-curated';
}
export function modelSupportsOutfitReference(model: Model): boolean {
  return modelSupportsTransparency(model);
}
export function modelSupportsReferenceFidelity(model: Model): boolean {
  return model === 'v4.5-full' || model === 'v4.5-curated';
}
export function modelReferenceStrengthMax(model: Model): number {
  return modelSupportsOutfitReference(model) ? 5 : 1;
}
export function referenceBaseCaption(ref: Pick<GenerationReference, 'mode' | 'preferSameOutfit'>, isV5: boolean): string {
  if (!isV5) return ref.mode;
  if (ref.mode === 'outfit') return 'costume';
  if (ref.mode === 'character') return ref.preferSameOutfit === true ? 'character_mainoutfit' : 'character';
  if (ref.mode === 'character&style') return ref.preferSameOutfit === false ? 'character&style_anyoutfit' : 'character&style';
  return 'style';
}
/** Settings eligibility only: active Opus entitlement and V5 quota are checked separately. */
export function isFreeEligible(settings: Settings, hasReferences = false): boolean {
  return Object.hasOwn(MODEL_IDS, settings.model)
    && !hasReferences
    && Number.isInteger(settings.width) && settings.width >= 64 && settings.width % 64 === 0
    && Number.isInteger(settings.height) && settings.height >= 64 && settings.height % 64 === 0
    && settings.width * settings.height <= FREE_PIXEL_LIMIT
    && Number.isInteger(settings.steps) && settings.steps >= 1 && settings.steps <= 28;
}

function invalid(message: string): never { throw new NovelAIError('invalid', message); }
function validateInput(input: PayloadInput): void {
  const { settings: s, seed, references } = input;
  if (!Object.hasOwn(MODEL_IDS, s.model)) invalid('지원하지 않는 NovelAI 모델입니다.');
  for (const side of [s.width, s.height]) {
    if (!Number.isInteger(side) || side < 64 || side > 4096 || side % 64 !== 0) {
      invalid('이미지 크기는 64~4096 사이의 64 배수여야 합니다.');
    }
  }
  if (!Number.isInteger(s.steps) || s.steps < 1 || s.steps > 50) invalid('Steps는 1~50 정수여야 합니다.');
  const isV5 = modelSupportsTransparency(s.model);
  if (!Number.isFinite(s.guidance) || s.guidance < 0 || s.guidance > (isV5 ? 10 : 20)) {
    invalid(isV5 ? 'V5 Guidance는 0~10이어야 합니다.' : 'Guidance는 0~20이어야 합니다.');
  }
  const cfgRescale = s.cfgRescale ?? 0;
  if (!Number.isFinite(cfgRescale) || cfgRescale < 0 || cfgRescale > 1) invalid('CFG 스케일링은 0~1이어야 합니다.');
  if (!SAMPLERS.has(s.sampler) || (isV5 && s.sampler === 'ddim_v3')) invalid('선택한 모델에서 지원하지 않는 샘플러입니다.');
  if (!['white', 'transparent', 'custom', 'ai'].includes(s.background)) invalid('지원하지 않는 배경 설정입니다.');
  if (s.background === 'transparent' && !isV5) invalid('알파 투명 배경 생성은 V5에서 지원합니다. 모델을 직접 변경해 주세요.');
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) invalid('Seed는 0~4294967295 정수여야 합니다.');
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 50_000) invalid('프롬프트가 비어 있거나 너무 깁니다.');
  if (typeof input.negativePrompt !== 'string' || input.negativePrompt.length > 50_000) invalid('제외 프롬프트가 너무 깁니다.');
  if (!Array.isArray(references) || references.length > 8) invalid('참조 이미지는 작업당 최대 8개까지 지원합니다.');
  if (references.length && !modelSupportsReferences(s.model)) invalid('선택한 모델에서는 Precise Reference를 지원하지 않습니다.');
  const maxStrength = modelReferenceStrengthMax(s.model);
  for (const ref of references) {
    if (!Buffer.isBuffer(ref.data) || !ref.data.length || ref.data.length > MAX_IMAGE_BYTES) invalid('참조 이미지는 비어 있지 않은 32MB 이하 파일이어야 합니다.');
    if (!Number.isFinite(ref.strength) || ref.strength < 0 || ref.strength > maxStrength) invalid(`참조 강도는 0~${maxStrength}이어야 합니다.`);
    if (!Number.isFinite(ref.fidelity) || ref.fidelity < 0 || ref.fidelity > 1) invalid('참조 충실도는 0~1이어야 합니다.');
    if (!['character', 'style', 'character&style', 'outfit'].includes(ref.mode)) invalid('지원하지 않는 참조 모드입니다.');
    if (ref.mode === 'outfit' && !modelSupportsOutfitReference(s.model)) invalid('의상(Outfit) 레퍼런스는 V5에서만 지원합니다. 모델을 V5로 바꾸거나 참조 유형을 변경해 주세요.');
  }
  if (!s.allowAnlas && !isFreeEligible(s, references.length > 0)) {
    invalid('이 설정은 Anlas가 필요합니다. 해상도·Steps·참조를 조정하거나 Anlas 사용을 켜 주세요.');
  }
}

export function planV5ReferenceBucket(srcWidth: number, srcHeight: number) {
  const e = Math.max(srcWidth, 1);
  const t = Math.max(srcHeight, 1);
  const a = Math.log(e / t);
  let best = NAI_V5_REFERENCE_BUCKETS[0]!;
  let bestDiff = Math.abs(a - Math.log(best[0] / best[1]));
  for (const bucket of NAI_V5_REFERENCE_BUCKETS) {
    const diff = Math.abs(a - Math.log(bucket[0] / bucket[1]));
    if (diff < bestDiff) { best = bucket; bestDiff = diff; }
  }
  const [width, height] = best;
  const scale = Math.max(width / e, height / t);
  const resizeWidth = Math.max(Math.floor(e * scale + 0.5), width);
  const resizeHeight = Math.max(Math.floor(t * scale + 0.5), height);
  return {
    width, height, resizeWidth, resizeHeight,
    left: Math.floor((resizeWidth - width) / 2),
    top: Math.floor((resizeHeight - height) / 2),
  };
}

function detectLetterboxCrop(pixels: Buffer, width: number, height: number, channels: number) {
  const full = { left: 0, top: 0, width, height };
  if (width <= 0 || height <= 0 || channels < 3 || pixels.length < width * height * channels) return full;
  const isBlack = (idx: number) => pixels[idx]! <= 16 && pixels[idx + 1]! <= 16 && pixels[idx + 2]! <= 16;
  const rowBlack = (y: number) => {
    const step = Math.max(1, Math.floor(width / 256));
    let total = 0, black = 0;
    for (let x = 0; x < width; x += step) { total++; if (isBlack((y * width + x) * channels)) black++; }
    return black >= total * 0.99;
  };
  const colBlack = (x: number) => {
    const step = Math.max(1, Math.floor(height / 256));
    let total = 0, black = 0;
    for (let y = 0; y < height; y += step) { total++; if (isBlack((y * width + x) * channels)) black++; }
    return black >= total * 0.99;
  };
  let top = 0;
  while (top < height && rowBlack(top)) top++;
  if (top >= height) return full;
  let bottom = 0;
  while (bottom < height && rowBlack(height - 1 - bottom)) bottom++;
  let left = 0;
  while (left < width && colBlack(left)) left++;
  let right = 0;
  while (right < width && colBlack(width - 1 - right)) right++;
  const band = (a: number, b: number) => (a > 0 && b > 0 && Math.abs(a - b) <= 3 ? Math.min(a, b) : 0);
  const vBand = band(top, bottom), hBand = band(left, right);
  if (!vBand && !hBand) return full;
  if (vBand >= hBand) {
    const cut = vBand + 2, h = height - 2 * cut;
    return h >= 16 ? { left: 0, top: cut, width, height: h } : full;
  }
  const cut = hBand + 2, w = width - 2 * cut;
  return w >= 16 ? { left: cut, top: 0, width: w, height } : full;
}

async function prepareReference(data: Buffer, isV5: boolean): Promise<string> {
  try {
    // Decode bounds also protect against small compressed files with enormous dimensions.
    const oriented = await sharp(data, { limitInputPixels: 40_000_000, animated: false }).rotate().flatten({ background: '#000000' }).png().toBuffer();
    const meta = await sharp(oriented).metadata();
    if (!meta.width || !meta.height) invalid('참조 이미지의 크기를 읽을 수 없습니다.');
    if (!isV5) {
      const ratio = meta.width / meta.height;
      const [width, height] = [...REFERENCE_CANVASES].sort((a, b) =>
        Math.abs(Math.log(ratio / (a[0] / a[1]))) - Math.abs(Math.log(ratio / (b[0] / b[1]))))[0]!;
      return (await sharp(oriented)
        .resize(width, height, { fit: 'contain', background: '#000000' }).png().toBuffer()).toString('base64');
    }
    let source = oriented;
    let srcWidth = meta.width;
    let srcHeight = meta.height;
    if (REFERENCE_CANVASES.some(([w, h]) => w === meta.width && h === meta.height)) {
      const raw = await sharp(oriented).raw().toBuffer({ resolveWithObject: true });
      const crop = detectLetterboxCrop(raw.data, raw.info.width, raw.info.height, raw.info.channels);
      if (crop.width !== meta.width || crop.height !== meta.height) {
        source = await sharp(oriented).extract(crop).png().toBuffer();
        srcWidth = crop.width;
        srcHeight = crop.height;
      }
    }
    const plan = planV5ReferenceBucket(srcWidth, srcHeight);
    return (await sharp(source)
      .resize(plan.resizeWidth, plan.resizeHeight, { fit: 'fill' })
      .extract({ left: plan.left, top: plan.top, width: plan.width, height: plan.height })
      .png().toBuffer()).toString('base64');
  } catch (error) {
    if (error instanceof NovelAIError) throw error;
    invalid('참조 이미지 형식이 손상되었거나 지원되지 않습니다.');
  }
}

export async function buildPayload(input: PayloadInput): Promise<NovelAIPayload> {
  validateInput(input);
  const { settings: s, negativePrompt, seed, references } = input;
  const isV5 = modelSupportsTransparency(s.model);
  let prompt = input.prompt;
  if (s.background === 'transparent' && !/\btransparent background\b/i.test(prompt)) prompt += ', transparent background';
  const parameters: Record<string, unknown> = {
    params_version: isV5 ? 4 : 3,
    width: s.width, height: s.height, scale: s.guidance, steps: s.steps,
    sampler: s.sampler, noise_schedule: isV5 ? 'karras' : 'native',
    seed, n_samples: 1, image_format: 'png', negative_prompt: negativePrompt,
    qualityToggle: s.addQualityTags, // A provider metadata hint; caller composes actual quality text.
    cfg_rescale: s.cfgRescale ?? 0, use_coords: false, characterPrompts: [],
    prefer_brownian: s.sampler === 'k_euler_ancestral', deliberate_euler_ancestral_bug: false,
    v4_prompt: { caption: { base_caption: prompt, char_captions: [] }, use_coords: false, use_order: true },
    v4_negative_prompt: { caption: { base_caption: negativePrompt, char_captions: [] } },
  };
  if (isV5) {
    parameters.tag_hint_transparent_background = s.background === 'transparent';
    parameters.straight_alpha = true;
  } else {
    parameters.legacy = false;
    parameters.legacy_v3_extend = false;
    parameters.legacy_uc = false;
    parameters.autoSmea = false;
  }
  if (references.length) {
    parameters.director_reference_images = [];
    // Sequential preparation bounds native image-decoder memory.
    for (const ref of references) (parameters.director_reference_images as string[]).push(await prepareReference(ref.data, isV5));
    parameters.director_reference_descriptions = references.map(ref => ({ caption: { base_caption: referenceBaseCaption(ref, isV5), char_captions: [] }, legacy_uc: false }));
    parameters.director_reference_strength_values = references.map(ref => ref.strength);
    // V5 has no Fidelity slider (secondary is always 0); V4.5 inverts the user-facing Fidelity slider.
    parameters.director_reference_secondary_strength_values = references.map(ref => isV5 ? 0 : 1 - ref.fidelity);
    parameters.director_reference_information_extracted = references.map(() => 1);
  }
  return { input: prompt, model: MODEL_IDS[s.model], action: 'generate', parameters, ...(isV5 ? { use_new_shared_trial: true } : {}) };
}

function validToken(token: string): string {
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token.trim())) throw new NovelAIError('auth', 'API 토큰이 비어 있거나 형식이 잘못되었습니다.');
  return token.trim();
}
function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
}
function httpError(status: number): NovelAIError {
  // Never include provider bodies, request headers or raw thrown messages: they may echo a token.
  if (status === 401 || status === 403) return new NovelAIError('auth', 'NovelAI가 인증 또는 접근을 거부했습니다. 토큰과 구독을 확인해 주세요.', status);
  if (status === 402) return new NovelAIError('quota', 'NovelAI 생성에 필요한 사용량 또는 Anlas가 부족합니다.', status);
  if (status === 429 || status === 409) return new NovelAIError('rate_limit', 'NovelAI 요청 제한 또는 진행 중인 생성이 있습니다. 계정을 바꾸어 즉시 재시도하지 않습니다.', status);
  if (status === 408 || status === 504) return new NovelAIError('uncertain', 'NovelAI 응답 시간이 초과되었습니다. 생성 완료 여부가 불명확하므로 자동 재시도하지 않습니다.', status);
  if (status >= 500) return new NovelAIError('server', 'NovelAI 서버 오류가 발생했습니다.', status);
  return new NovelAIError('invalid', 'NovelAI가 생성 설정 또는 요청을 거부했습니다.', status);
}
async function readLimited(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw new Error('Response too large');
  }
  if (!response.body) throw new Error('Empty response');
  const reader = response.body.getReader();
  let length = 0;
  const chunks: Buffer[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) { await reader.cancel(); throw new Error('Response too large'); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, length);
}
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function nonnegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

async function readSubscription(token: string, signal?: AbortSignal): Promise<SubscriptionStatus> {
  const auth = validToken(token);
  try {
    const response = await fetch(`${API}/user/subscription`, {
      headers: { Authorization: `Bearer ${auth}`, Accept: 'application/json' },
      signal: combinedSignal(30_000, signal), redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      // A timed-out read-only lookup cannot have submitted an image generation.
      if (response.status === 408 || response.status === 504) throw new NovelAIError('server', 'NovelAI 구독 조회 시간이 초과되었습니다.', response.status);
      throw httpError(response.status);
    }
    const sub = record(JSON.parse((await readLimited(response, 1024 * 1024)).toString('utf8')));
    if (!sub || typeof sub.active !== 'boolean') throw new Error('Missing subscription data');
    const tier = nonnegative(sub.tier);
    const usage = record(sub.usage);
    const percent = nonnegative(usage?.percent);
    const purchased = usage && Object.hasOwn(usage, 'purchasedPercent') ? nonnegative(usage.purchasedPercent) : 0;
    const quotaKnown = percent !== null && purchased !== null && typeof usage?.isNegative === 'boolean';
    const steps = record(sub.trainingStepsLeft);
    const fixed = nonnegative(steps?.fixedTrainingStepsLeft);
    const paid = nonnegative(steps?.purchasedTrainingSteps);
    return {
      active: sub.active,
      tier: tier !== null && Number.isInteger(tier) ? tier : null,
      quota: quotaKnown ? percent + purchased : null,
      unavailable: usage?.isNegative === true,
      anlas: fixed !== null && paid !== null ? fixed + paid : null,
    };
  } catch (error) {
    if (error instanceof NovelAIError) throw error;
    throw new NovelAIError('server', 'NovelAI 구독·사용량을 확인할 수 없습니다. 조회가 복구되기 전에는 무료 생성을 시작하지 않습니다.');
  }
}
export async function fetchSubscription(token: string): Promise<SubscriptionStatus> {
  return readSubscription(token);
}

async function decodeImage(body: Buffer, contentType: string): Promise<{ buffer: Buffer; mime: string }> {
  let image = body;
  if (contentType.includes('json')) {
    const json: unknown = JSON.parse(body.toString('utf8'));
    const images = Array.isArray(json) ? json : record(json)?.images;
    if (!Array.isArray(images) || !images.length) throw new Error('No image');
    const first: unknown = images[0];
    const encoded = typeof first === 'string' ? first : record(first)?.image;
    if (typeof encoded !== 'string' || encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 64) throw new Error('Invalid base64 image');
    const base64 = encoded.replace(/^data:image\/(?:png|webp);base64,/, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('Invalid base64');
    image = Buffer.from(base64, 'base64');
  } else if (body.length >= 4 && body.readUInt32LE(0) === 0x04034b50) {
    const files = readSafeZip(body, {
      maxEntries: 64,
      maxUnpackedBytes: MAX_RESPONSE_BYTES,
      maxEntryBytes: MAX_IMAGE_BYTES,
      maxCompressionRatio: 100,
    });
    const entry = [...files.entries()].find(([name]) => /\.(png|webp)$/i.test(name));
    if (!entry || !entry[1].length || entry[1].length > MAX_IMAGE_BYTES) throw new Error('Invalid archive image size');
    image = entry[1]; // Never extract paths to disk.
  }
  if (!image.length || image.length > MAX_IMAGE_BYTES) throw new Error('Invalid image size');
  const png = image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const webp = image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP';
  if (!png && !webp) throw new Error('Unsupported image format');
  const meta = await sharp(image, { limitInputPixels: 16_777_216 }).metadata();
  if (!meta.width || !meta.height || (meta.pages ?? 1) > 1) throw new Error('Invalid image');
  // Metadata alone can succeed for a truncated pixel stream. Decode fully without
  // re-encoding, so provider metadata and alpha are retained in the returned bytes.
  await sharp(image, { limitInputPixels: 16_777_216, failOn: 'error' }).stats();
  return { buffer: image, mime: png ? 'image/png' : 'image/webp' };
}

export async function generateImage(input: PayloadInput & { token: string; signal?: AbortSignal }): Promise<{ buffer: Buffer; mime: string }> {
  const token = validToken(input.token);
  const payload = await buildPayload(input);
  if (input.signal?.aborted) invalid('생성 요청을 전송하기 전에 작업이 취소되었습니다.');
  if (!input.settings.allowAnlas) {
    // A final read reduces accidental paid fallback, but the provider offers no documented
    // atomic free-only parameter. Another client can still spend quota after this read.
    const sub = await readSubscription(token, input.signal);
    if (!sub.active || sub.tier !== OPUS_TIER) throw new NovelAIError('auth', '무료 생성에는 활성 Opus 구독이 필요합니다.');
    if (modelSupportsTransparency(input.settings.model)) {
      if (sub.quota === null) throw new NovelAIError('server', 'V5 무료 사용량을 확인할 수 없어 생성을 보류합니다.');
      const minimum = Math.max(1, Number.isFinite(input.settings.minQuotaPercent) ? input.settings.minQuotaPercent : 1);
      if (sub.unavailable || sub.quota < minimum) throw new NovelAIError('quota', 'V5 무료 사용량이 설정한 최소 잔량보다 적습니다.');
    }
  }
  if (input.signal?.aborted) invalid('생성 요청을 전송하기 전에 작업이 취소되었습니다.');
  try {
    const response = await fetch(`${API}/ai/generate-image`, {
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/zip' },
      body: JSON.stringify(payload), signal: combinedSignal(120_000, input.signal),
    });
    if (!response.ok) { await response.body?.cancel(); throw httpError(response.status); }
    const body = await readLimited(response, MAX_RESPONSE_BYTES);
    return await decodeImage(body, response.headers.get('content-type') ?? '');
  } catch (error) {
    if (error instanceof NovelAIError) throw error;
    throw new NovelAIError('uncertain', '이미지 요청 이후 응답을 확인하지 못했습니다. 생성·과금 여부가 불명확하므로 자동 재시도하지 않습니다.');
  }
}
