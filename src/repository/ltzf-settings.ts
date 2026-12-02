import "server-only";

import { eq } from "drizzle-orm";
import { type Database, db } from "@/drizzle/db";
import { ltzfMerchantCredentials, ltzfSettings } from "@/drizzle/schema";
import {
  getLtzfCheckout,
  getLtzfEnvironment,
  getLtzfMerchant,
  type LtzfCheckout,
  type LtzfMerchant,
} from "@/lib/payments/ltzf";
import { openLtzfSecret, sealLtzfSecret } from "@/lib/payments/ltzf-credential";
import {
  LtzfSettingsError,
  type LtzfSettingsUpdate,
  type LtzfSettingsView,
} from "@/lib/payments/ltzf-settings-types";

import {
  isLtzfMerchantId,
  parseLtzfNotifyUrl,
  parseLtzfPrice,
} from "@/lib/payments/ltzf-validation";

const SETTINGS_ID = 1;

async function readActiveSettings() {
  const [row] = await db
    .select({ settings: ltzfSettings, encryptedSecret: ltzfMerchantCredentials.encryptedSecret })
    .from(ltzfSettings)
    .leftJoin(
      ltzfMerchantCredentials,
      eq(ltzfMerchantCredentials.merchantId, ltzfSettings.merchantId)
    )
    .where(eq(ltzfSettings.id, SETTINGS_ID));
  return row;
}

type SavedSettings = Pick<
  typeof ltzfSettings.$inferSelect,
  "enabled" | "merchantId" | "notifyUrl" | "fenPerUsd"
>;

function adminView(settings: SavedSettings, hasSecret: boolean): LtzfSettingsView {
  return {
    source: "database",
    enabled: settings.enabled,
    merchantId: settings.merchantId,
    notifyUrl: settings.notifyUrl,
    cnyPerUsd: settings.fenPerUsd === null ? "" : (settings.fenPerUsd / 100).toFixed(2),
    hasSecret,
  };
}

export async function getAdminLtzfSettings(): Promise<LtzfSettingsView> {
  const row = await readActiveSettings();
  if (row) return adminView(row.settings, row.encryptedSecret !== null);
  const env = getLtzfEnvironment();
  return {
    source: "environment",
    enabled: getLtzfCheckout(env) !== null,
    merchantId: env.merchantId,
    notifyUrl: env.notifyUrl,
    cnyPerUsd: env.cnyPerUsd,
    hasSecret: getLtzfMerchant(env) !== null,
  };
}

export async function getActiveLtzfCheckout(): Promise<LtzfCheckout | null> {
  const row = await readActiveSettings();
  if (!row) return getLtzfCheckout();
  const { enabled, merchantId, notifyUrl, fenPerUsd } = row.settings;
  if (!enabled || !row.encryptedSecret || !fenPerUsd) return null;
  return {
    merchantId,
    notifyUrl,
    fenPerUsd,
    secret: openLtzfSecret(merchantId, row.encryptedSecret),
  };
}

async function findCredential(connection: Pick<Database, "select">, merchantId: string) {
  const [row] = await connection
    .select({ secret: ltzfMerchantCredentials.encryptedSecret })
    .from(ltzfMerchantCredentials)
    .where(eq(ltzfMerchantCredentials.merchantId, merchantId));
  return row?.secret;
}

export async function getLtzfMerchantForOrder(merchantId: string): Promise<LtzfMerchant | null> {
  if (!isLtzfMerchantId(merchantId)) return null;
  const secret = await findCredential(db, merchantId);
  if (secret) return { merchantId, secret: openLtzfSecret(merchantId, secret) };
  const env = getLtzfMerchant();
  return env?.merchantId === merchantId ? env : null;
}

function validateSettings(input: LtzfSettingsUpdate): SavedSettings {
  const merchantId = input.merchantId.trim();
  const url = input.notifyUrl.trim();
  const price = input.cnyPerUsd.trim();
  // Allow an incomplete configuration while checkout is paused.
  if ((input.enabled || merchantId || input.secret?.trim()) && !isLtzfMerchantId(merchantId)) {
    throw new LtzfSettingsError("invalid_merchant");
  }
  const notifyUrl = parseLtzfNotifyUrl(url);
  if ((input.enabled || url) && !notifyUrl) throw new LtzfSettingsError("invalid_callback");
  const fenPerUsd = parseLtzfPrice(price);
  if ((input.enabled || price) && !fenPerUsd) throw new LtzfSettingsError("invalid_price");
  return { enabled: input.enabled, merchantId, notifyUrl: notifyUrl ?? "", fenPerUsd };
}

export async function saveAdminLtzfSettings(input: LtzfSettingsUpdate): Promise<LtzfSettingsView> {
  const settings = validateSettings(input);
  const secret = input.secret?.trim();
  if (secret && (secret.length > 1024 || /[\r\n\0]/.test(secret))) {
    throw new LtzfSettingsError("invalid_secret");
  }
  return db.transaction(async (tx) => {
    // The singleton row serializes all changes. A credential error rolls back the settings too.
    const [first] = await tx
      .insert(ltzfSettings)
      .values({ id: SETTINGS_ID, ...settings })
      .onConflictDoNothing()
      .returning({ id: ltzfSettings.id });
    if (!first) await tx.update(ltzfSettings).set(settings).where(eq(ltzfSettings.id, SETTINGS_ID));

    const legacy = getLtzfMerchant();
    if (first && legacy && legacy.merchantId !== settings.merchantId) {
      // Orders created before the first settings save must remain verifiable after an env change.
      await tx
        .insert(ltzfMerchantCredentials)
        .values({
          merchantId: legacy.merchantId,
          encryptedSecret: sealLtzfSecret(legacy.merchantId, legacy.secret),
        })
        .onConflictDoNothing();
    }

    const stored = await findCredential(tx, settings.merchantId);
    const inherited =
      !stored && legacy?.merchantId === settings.merchantId ? legacy.secret : undefined;
    const replacement = secret || inherited;
    if (replacement) {
      const encryptedSecret = sealLtzfSecret(settings.merchantId, replacement);
      await tx
        .insert(ltzfMerchantCredentials)
        .values({ merchantId: settings.merchantId, encryptedSecret })
        .onConflictDoUpdate({
          target: ltzfMerchantCredentials.merchantId,
          set: { encryptedSecret },
        });
    } else if (settings.enabled) {
      if (!stored) throw new LtzfSettingsError("secret_required");
      openLtzfSecret(settings.merchantId, stored);
    }
    return adminView(settings, Boolean(stored || replacement));
  });
}
