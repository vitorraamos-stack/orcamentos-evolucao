import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { ticketReferenceSchema } from "../../../shared/digisac/context.js";

const lifetimeMs = 20 * 60 * 1000;
const sessionSchema = ticketReferenceSchema.extend({
  actorId: z.uuid(),
  accessToken: z.string().min(1).max(16377),
  expiresAt: z.number().int(),
});

function deriveKey(secret: string) {
  return createHmac("sha256", secret).update("evolusystem/digisac/embedded-briefing/v1").digest();
}

export function sealEmbeddedSession(secret: string, session: Omit<z.infer<typeof sessionSchema>, "expiresAt">) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(secret), nonce, { authTagLength: 16 });
  const payload = sessionSchema.parse({ ...session, expiresAt: Date.now() + lifetimeMs });
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return "v1." + Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}

export function openEmbeddedSession(secret: string, token: string) {
  if (token.length > 24500 || !/^v1\.[a-zA-Z0-9_-]+$/.test(token)) return null;
  try {
    const packed = Buffer.from(token.slice(3), "base64url");
    if (packed.length <= 28 || packed.toString("base64url") !== token.slice(3)) return null;
    const decipher = createDecipheriv("aes-256-gcm", deriveKey(secret), packed.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(packed.subarray(12, 28));
    const decoded = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]);
    const session = sessionSchema.parse(JSON.parse(decoded.toString("utf8")));
    return session.expiresAt > Date.now() ? session : null;
  } catch {
    return null;
  }
}
