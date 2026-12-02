import "server-only";

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { getEnvConfig } from "@/lib/config/env.schema";
import { LtzfSettingsError } from "./ltzf-settings-types";

function deploymentKeys(): string[] {
  const { CSRF_SECRET, ADMIN_TOKEN, DSN } = getEnvConfig();
  // Installations with only database-backed admin accounts can use their database password.
  const keys = [CSRF_SECRET, ADMIN_TOKEN, DSN && URL.parse(DSN)?.password];
  return keys.filter((value): value is string => Boolean(value));
}

function encryptionKey(root: string) {
  return hkdfSync("sha256", root, "claude-code-hub", "ltzf/merchant-secret/v1", 32);
}

export function sealLtzfSecret(merchantId: string, value: string): string {
  const [root] = deploymentKeys();
  if (!root) throw new LtzfSettingsError("storage_key_unavailable");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(root), iv);
  cipher.setAAD(Buffer.from(merchantId));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")}`;
}

export function openLtzfSecret(merchantId: string, sealed: string): string {
  if (sealed.startsWith("v1.")) {
    const packed = Buffer.from(sealed.slice(3), "base64url");
    for (const root of deploymentKeys()) {
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          encryptionKey(root),
          packed.subarray(0, 12)
        );
        decipher.setAAD(Buffer.from(merchantId));
        decipher.setAuthTag(packed.subarray(12, 28));
        return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString(
          "utf8"
        );
      } catch {
        // An existing deployment may have since configured a higher-priority key.
      }
    }
  }
  throw new LtzfSettingsError("storage_key_unavailable");
}
