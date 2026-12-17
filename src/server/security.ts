import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const HEX_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

/** Constant-time secret equality check covering both length and contents, rejecting empty secrets. */
export function sameSecret(a: string, b: string): boolean {
  if (!a || !b) return false;
  const aa = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  const da = createHash('sha256').update(aa).digest();
  const db = createHash('sha256').update(bb).digest();
  return timingSafeEqual(da, db) && aa.length === bb.length && timingSafeEqual(aa, bb);
}

/** Load or atomically initialize a 64-hex CSPRNG capability/automation token with 0600 permissions. */
export function loadHexToken(dataDir: string, filename: string, corruptedMessage: string): string {
  const fullPath = path.join(dataDir, filename);
  let token: string;
  try {
    token = readFileSync(fullPath, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    token = randomBytes(32).toString('hex');
    try {
      writeFileSync(fullPath, token, { flag: 'wx', mode: 0o600 });
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError;
      token = readFileSync(fullPath, 'utf8').trim();
    }
  }
  if (!HEX_TOKEN_PATTERN.test(token)) {
    throw new Error(corruptedMessage);
  }
  return token;
}

/** Redact sensitive secrets (both raw and URL-encoded forms) from error or log strings. */
export function redactSecrets(message: string, secrets: readonly string[]): string {
  if (!message || !secrets.length) return message;
  let out = message;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join('[REDACTED]');
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret && encoded.length >= 4) {
        out = out.split(encoded).join('[REDACTED]');
      }
    } catch {
      /* ignore malformed surrogate sequences */
    }
  }
  return out;
}
