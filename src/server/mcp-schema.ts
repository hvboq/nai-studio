import { z } from 'zod';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

/** Advertise one primitive type; retain legacy null calls without changing the internal/UI schema. */
export const mcpFolderId = z.preprocess(value => value === null ? 'unfiled' : value,
  z.string().min(1).max(36).refine(value => value === 'unfiled' || z.uuid().safeParse(value).success, '폴더 UUID 또는 unfiled를 사용하세요.')
    .describe('폴더 UUID. 미분류는 문자열 unfiled를 사용합니다.'))
  .transform(value => value === 'unfiled' ? null : value);

function stripNestedAdditionalProperties(node: unknown, isRoot = true): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) stripNestedAdditionalProperties(item, false);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (!isRoot && 'additionalProperties' in obj) {
    delete obj.additionalProperties;
  }
  for (const value of Object.values(obj)) {
    stripNestedAdditionalProperties(value, false);
  }
}

/** Risu/model bridges may drop $ref-only properties or truncate deep schemas. Render each occurrence and relax nested additionalProperties for discovery; tools/call still validates strictly with Zod. */
export function inlineToolSchema(schema: z.ZodType): Tool['inputSchema'] {
  const result = z.toJSONSchema(schema, { target: 'draft-07', io: 'input', reused: 'inline' });
  if (!('type' in result) || result.type !== 'object') throw new Error('MCP 도구 입력은 객체여야 합니다.');
  stripNestedAdditionalProperties(result, true);
  return result as Tool['inputSchema'];
}
