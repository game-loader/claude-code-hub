// @vitest-environment node

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LtzfSettingsUpdate } from "@/lib/payments/ltzf-settings-types";

const dsn = process.env.DSN;
const notifyUrl = "https://hub.example.com/api/payments/ltzf/notify";
const original: LtzfSettingsUpdate = {
  enabled: true,
  merchantId: "merchant-a",
  notifyUrl,
  cnyPerUsd: "7.25",
};
const second = { ...original, merchantId: "merchant-b", cnyPerUsd: "9.50" };
const storageKey = vi.hoisted(() => ({ ADMIN_TOKEN: "fixture-deployment-key" }));

describe.skipIf(!dsn)("admin LTZF configuration in PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  let settings: typeof import("@/repository/ltzf-settings");
  let orders: typeof import("@/repository/quota-topups");

  beforeAll(async () => {
    sql = postgres(dsn!, { max: 1 });
    // Shadow the migrated tables in this connection; the installation's actual settings are untouched.
    await sql`SET search_path TO pg_temp, public`;
    for (const table of [
      "ltzf_settings",
      "ltzf_merchant_credentials",
      "users",
      "quota_topups",
      "prepaid_wallets",
    ]) {
      await sql`CREATE TEMP TABLE ${sql(table)} (LIKE public.${sql(table)} INCLUDING ALL)`;
    }
    await sql`INSERT INTO users (id, name) VALUES (7, 'ltzf-settings-test')`;
    vi.resetModules();
    vi.doMock("@/drizzle/db", () => ({ db: drizzle(sql) }));
    vi.doMock("@/lib/config/env.schema", () => ({ getEnvConfig: () => storageKey }));
    settings = await import("@/repository/ltzf-settings");
    orders = await import("@/repository/quota-topups");
  });
  afterAll(async () => {
    vi.doUnmock("@/drizzle/db");
    vi.doUnmock("@/lib/config/env.schema");
    await sql?.end();
  });
  beforeEach(async () => {
    await sql`TRUNCATE pg_temp.ltzf_settings, pg_temp.ltzf_merchant_credentials, pg_temp.quota_topups, pg_temp.prepaid_wallets`;
    vi.stubEnv("LTZF_MCH_ID", original.merchantId);
    vi.stubEnv("LTZF_KEY", "signing-key-a");
    vi.stubEnv("LTZF_NOTIFY_URL", notifyUrl);
    vi.stubEnv("LTZF_CNY_PER_USD", original.cnyPerUsd);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("inherits the installed merchant, preserves a blank key on edits and keeps responses write-only", async () => {
    expect(await settings.getAdminLtzfSettings()).toEqual({
      ...original,
      source: "environment",
      hasSecret: true,
    });
    expect(await settings.getActiveLtzfCheckout()).toMatchObject({ fenPerUsd: 725 });
    expect(await settings.getLtzfMerchantForOrder(original.merchantId)).toEqual({
      merchantId: original.merchantId,
      secret: "signing-key-a",
    });

    const edited = { ...original, cnyPerUsd: "8.35", secret: "" };
    const saved = await settings.saveAdminLtzfSettings(edited);
    expect(saved).toEqual({ ...original, cnyPerUsd: "8.35", source: "database", hasSecret: true });
    const [{ encrypted_secret: stored }] =
      await sql`SELECT encrypted_secret FROM ltzf_merchant_credentials`;
    expect(stored).not.toContain("signing-key-a");
    vi.stubEnv("LTZF_KEY", undefined);
    expect(await settings.getActiveLtzfCheckout()).toEqual({
      merchantId: original.merchantId,
      notifyUrl,
      fenPerUsd: 835,
      secret: "signing-key-a",
    });
    await settings.saveAdminLtzfSettings({ ...edited, secret: "rotated-key" });
    await settings.saveAdminLtzfSettings({ ...edited, enabled: false });
    expect(await settings.getActiveLtzfCheckout()).toBeNull();
    expect(await settings.getLtzfMerchantForOrder(original.merchantId)).toMatchObject({
      secret: "rotated-key",
    });
    expect(await settings.getLtzfMerchantForOrder("unknown")).toBeNull();
    expect(await settings.getLtzfMerchantForOrder("bad merchant")).toBeNull();
  });

  it("reconciles orders for both merchants after switching configuration and pausing checkout", async () => {
    const gateway = vi.fn().mockImplementation(async (url: string, req: RequestInit) => {
      const fields = new URLSearchParams(String(req.body));
      if (url.endsWith("/native")) {
        return Response.json({ code: 0, data: { QRcode_url: "https://api.ltzf.cn/qr/test.png" } });
      }
      const merchant = fields.get("mch_id");
      return Response.json({
        code: 0,
        data: {
          mch_id: merchant,
          out_trade_no: fields.get("out_trade_no"),
          order_no: `provider-${merchant}`,
          pay_no: `payment-${merchant}`,
          pay_status: 1,
          total_fee: merchant === original.merchantId ? "7.25" : "9.50",
        },
      });
    });
    vi.stubGlobal("fetch", gateway);
    const first = await orders.startTopup(7, 1, "Test");
    await settings.saveAdminLtzfSettings({ ...second, secret: "signing-key-b" });
    vi.stubEnv("LTZF_MCH_ID", undefined);
    vi.stubEnv("LTZF_KEY", undefined);
    await sql`UPDATE quota_topups SET created_at = now() - interval '20 minutes' WHERE order_no=${first.orderNo}`;
    const next = await orders.startTopup(7, 1, "Test");
    expect(next.amountFen).toBe(950);
    await settings.saveAdminLtzfSettings({ ...second, enabled: false });
    await expect(orders.startTopup(7, 1, "Test")).rejects.toMatchObject({ code: "disabled" });
    expect(await orders.syncTopup(7, first.orderNo)).toMatchObject({
      orderNo: first.orderNo,
      status: "paid",
    });
    expect(await orders.syncTopup(7, next.orderNo)).toMatchObject({
      orderNo: next.orderNo,
      status: "paid",
    });
    expect(await orders.listTopups(7)).toMatchObject({
      fenPerUsd: null,
      balanceUsd: "2.000000000000000",
    });
    expect(await settings.getLtzfMerchantForOrder(original.merchantId)).toMatchObject({
      secret: "signing-key-a",
    });
    expect(await settings.getLtzfMerchantForOrder(second.merchantId)).toMatchObject({
      secret: "signing-key-b",
    });
  });

  it("rolls back an incomplete merchant switch and accepts an empty disabled configuration", async () => {
    await expect(settings.saveAdminLtzfSettings(second)).rejects.toMatchObject({
      reason: "secret_required",
    });
    expect((await settings.getAdminLtzfSettings()).source).toBe("environment");
    expect(await sql`SELECT merchant_id FROM ltzf_merchant_credentials`).toHaveLength(0);
    await settings.saveAdminLtzfSettings({
      enabled: false,
      merchantId: "",
      notifyUrl: "",
      cnyPerUsd: "",
    });
    expect(await settings.getAdminLtzfSettings()).toEqual({
      enabled: false,
      merchantId: "",
      notifyUrl: "",
      cnyPerUsd: "",
      hasSecret: false,
      source: "database",
    });
    await settings.saveAdminLtzfSettings({ ...second, secret: "only-for-b" });
    await expect(
      settings.saveAdminLtzfSettings({ ...second, merchantId: "merchant-c" })
    ).rejects.toMatchObject({ reason: "secret_required" });
    expect((await settings.getAdminLtzfSettings()).merchantId).toBe(second.merchantId);
  });

  it.each([
    [{ merchantId: "bad id" }, "invalid_merchant"],
    [{ merchantId: "a".repeat(65) }, "invalid_merchant"],
    [{ notifyUrl: "https://example.com/other" }, "invalid_callback"],
    [{ notifyUrl: `${notifyUrl}?query=1` }, "invalid_callback"],
    [{ cnyPerUsd: "0" }, "invalid_price"],
    [{ cnyPerUsd: "0.001" }, "invalid_price"],
    [{ cnyPerUsd: "1000" }, "invalid_price"],
    [{ secret: "a\nb" }, "invalid_secret"],
  ] as const)("rejects invalid settings without changing checkout", async (overrides, reason) => {
    await expect(
      settings.saveAdminLtzfSettings({ ...original, ...overrides })
    ).rejects.toMatchObject({ reason });
    expect((await settings.getAdminLtzfSettings()).source).toBe("environment");
  });
});
