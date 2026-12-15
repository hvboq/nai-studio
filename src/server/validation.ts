import { z } from 'zod';
const makeText = () => z.string().max(20000);
const makeName = () => z.string().trim().min(1).max(160);
const makeEmotionKey = () => z.string().regex(/^[a-z][a-z0-9_\-]{0,79}$/, '감정 키는 소문자 영문으로 시작하고 영문·숫자·밑줄을 사용하세요.');
const makeDesignText = () => z.string().max(20000).refine(value => value.trim().length > 0, '설계 내용을 작성하세요.');
const makeIdentityPart = () => z.object({ description: makeDesignText(), tags: makeText() }).strict();

export const text = makeText();
export const name = makeName();
export const folderIdSchema = z.uuid().nullable();
export const folderSchema = z.object({ name: makeName() }).strict();
export const folderListSchema = z.object({ folderId: folderIdSchema.optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(100).optional() }).strict();
export const moveProjectsSchema = z.object({ projectIds: z.array(makeName()).min(1).max(10000), folderId: folderIdSchema }).strict();
export const importCharacterFilesSchema = z.object({ paths: z.array(z.string().min(1).max(4096)).min(1).max(110), folderId: folderIdSchema.optional() }).strict();
const makeDimension = () => z.number().int().min(64).max(4096).multipleOf(64);
const makeSeed = () => z.number().int().min(0).max(4294967295);

export const emotionKey = makeEmotionKey();
export const modelSchema = z.enum(['v4.5-full','v4.5-curated','v5-full','v5-curated']);
const settingsBaseShape = {
  stylePrompt: makeText(), qualityPrompt: makeText(), suffixPrompt: makeText(), negativePrompt: makeText(), addQualityTags: z.boolean(), allowAiStyleEdit: z.boolean(), allowMcpAgentCall: z.boolean(), agentSystemPrompt: makeText().optional(),
  model: modelSchema, framing: z.enum(['full_body','cowboy_shot','upper_body']), background: z.enum(['white','transparent','custom','ai']), backgroundPrompt: makeText().optional(),
  width: makeDimension(), height: makeDimension(),
  steps: z.number().int().min(1).max(50), guidance: z.number().min(0).max(20), cfgRescale: z.number().min(0).max(1), sampler: z.enum(['k_euler','k_euler_ancestral','k_dpmpp_2m','k_dpmpp_2s_ancestral','k_dpmpp_sde','k_dpmpp_2m_sde','ddim_v3']),
  seed: makeSeed().nullable(), delayMs: z.number().int().min(1000).max(600000),
  autoSwitchAccounts: z.boolean(), minQuotaPercent: z.number().min(0).max(100), allowAnlas: z.boolean(),
  exportQuality: z.number().int().min(1).max(100), exportMaxSide: z.number().int().min(0).max(8192),
  githubRepo: z.string().trim().max(200).optional()
};
export const settingsPatchSchema = z.object(settingsBaseShape).strict().partial();
export const styleGenerationSchema = z.object(settingsBaseShape).omit({ stylePrompt: true, qualityPrompt: true, suffixPrompt: true, negativePrompt: true }).strict().partial();
export const settingsSchema = z.object({
  ...settingsBaseShape,
  allowAiStyleEdit: z.boolean().default(false),
  allowMcpAgentCall: z.boolean().default(false),
  cfgRescale: z.number().min(0).max(1).default(0),
}).strict();
export const referenceSchema = z.object({ assetId: makeName(), enabled: z.boolean(), strength: z.number().min(0).max(5), fidelity: z.number().min(0).max(1), mode: z.enum(['character','style','character&style','outfit']), preferSameOutfit: z.boolean().optional() }).strict();
export const projectCreateSchema = z.object({ name: makeName(), exportName: makeName().optional(), folderId: folderIdSchema.optional(), sheet: z.string().max(1000000).optional(), characterTags: makeText().optional(), characterNaturalLanguage: makeText().optional(), negativeTags: makeText().optional() }).strict();
export const projectPatchSchema = z.object({ name: makeName().optional(), exportName: makeName().optional(), stylePresetId: makeName().nullable().optional(), sheet: z.string().max(1000000).optional(), characterTags: makeText().optional(), characterNaturalLanguage: makeText().optional(), negativeTags: makeText().optional(), references: z.array(referenceSchema).max(16).optional() }).strict();
export const folderStyleSchema = z.object({ stylePresetId: makeName().nullable(), overwriteExisting: z.boolean().optional() }).strict();
export const readModuleSchema = z.object({ moduleId: makeName() }).strict();
export const checkpointSchema = z.object({ label: z.string().trim().max(160).optional() }).strict();
export const rollbackProjectSchema = z.object({ snapshotId: makeName(), presetKey: makeEmotionKey().optional(), restoreImageSelections: z.boolean().optional() }).strict();
export const rollbackFolderSchema = z.object({ mode: z.enum(['last-ai', 'batch']), batchId: makeName().optional(), restoreImageSelections: z.boolean().optional() }).strict();
export const presetSchema = z.object({ key: makeEmotionKey(), label: makeName(), prompt: makeText(), framing: makeText().optional(), background: makeText().optional(), width: makeDimension().nullable().optional(), height: makeDimension().nullable().optional(), seed: makeSeed().nullable().optional(), naturalLanguage: makeText().optional(), negativePrompt: makeText().optional(), enabled: z.boolean().optional(), detachCharacterDesign: z.boolean().optional(), interpretation: makeText().optional() }).strict();
export const batchSchema = z.object({ projectIds: z.array(makeName()).max(500).optional(), presetIds: z.array(makeName()).max(10000).optional(), force: z.boolean().optional() }).strict();
export const uiBatchSchema = z.object({ projectIds: z.array(makeName()).max(500).optional(), presetIds: z.array(makeName()).max(10000).optional(), force: z.boolean().optional(), confirmReferenceAnlas: z.boolean().optional() }).strict();
export const addReferencesFromAssetsSchema = z.object({ assetIds: z.array(makeName()).min(1).max(16), mode: z.enum(['character','style','character&style','outfit']).optional() }).strict();
export const exportSchema = z.object({ projectIds: z.array(makeName()).optional(), presetIds: z.array(makeName()).optional(), presetKeys: z.array(makeName()).optional(), assetIds: z.array(makeName()).optional(), quality: z.number().int().min(1).max(100).optional(), maxSide: z.number().int().min(0).max(8192).optional(), folders: z.boolean().optional() }).strict();
const forbidden = /(?:\b(?:artist|style|quality|aesthetic|masterpiece|photorealistic|watercolor|oil painting|rendering|illustration style)\b|화풍|그림체|퀄리티)/i;
const protectedBackground = /\b(?:(?:white|black|transparent|simple|colored|colourful|colorful) background|background removal)\b/i;
export function validateAgentTags(value: string, options: { allowBackground?: boolean } = {}) {
  if (forbidden.test(value) || (!options.allowBackground && protectedBackground.test(value))) {
    throw new Error(options.allowBackground
      ? 'AI는 화풍·품질 지시를 작성할 수 없습니다. 외형·의상·구도·배경·표정·행동 태그만 전달하세요.'
      : 'AI는 화풍·품질·배경 지시를 작성할 수 없습니다. 외형·의상·구도·표정·행동 태그만 전달하세요.');
  }
  return value;
}
export const characterDesignInputSchema = z.object({
  concept: makeDesignText(),
  naturalLanguage: makeText().optional(),
  sourceFacts: z.array(makeDesignText()).min(1).max(256),
  inferences: z.array(z.object({ decision: makeDesignText(), reason: makeDesignText() }).strict()).max(256),
  identity: z.object({
    body: makeIdentityPart(), face: makeIdentityPart(), hair: makeIdentityPart(),
    eyes: makeIdentityPart(), skin: makeIdentityPart(), outfit: makeIdentityPart(),
    accessories: makeIdentityPart(),
  }).strict(),
  personality: z.object({
    disposition: makeDesignText(), socialBehavior: makeDesignText(), emotionalTension: makeDesignText(),
    expressionHabits: z.array(makeDesignText()).min(1).max(128),
  }).strict(),
}).strict();
export const agentPlanSchema = z.object({
  projectId: makeName(), sourceRevision: z.number().int().positive(), sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  targetModel: modelSchema, promptContextFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  exportName: makeName().optional(), negativeTags: makeText().optional(), design: characterDesignInputSchema.optional(),
  presets: z.array(z.object({ key: makeEmotionKey(), label: makeName(), prompt: makeDesignText(), framing: makeText().optional(), background: makeText().optional(), width: makeDimension().optional(), height: makeDimension().optional(), naturalLanguage: makeText().optional(), negativePrompt: makeText().optional(), enabled: z.boolean().optional(), detachCharacterDesign: z.boolean().optional(), interpretation: makeDesignText() }).strict()).min(1).max(256),
}).strict();
export const setPresetSeedSchema = z.object({
  projectId: makeName(),
  presetKey: makeEmotionKey(),
  seed: makeSeed().optional(),
}).strict();
export const updateStylePromptsSchema = z.object({
  stylePrompt: makeText().optional(),
  qualityPrompt: makeText().optional(),
  suffixPrompt: makeText().optional(),
  negativePrompt: makeText().optional(),
  addQualityTags: z.boolean().optional(),
  savePresetName: makeName().optional(),
}).strict();
export const mcpRunAgentSchema = z.object({
  mode: z.enum(['single', 'folder']),
  projectId: makeName().optional(),
  projectIds: z.array(makeName()).min(1).max(200).optional(),
  instruction: z.string().trim().min(1).max(10000),
  wait: z.boolean().optional(),
}).strict();
