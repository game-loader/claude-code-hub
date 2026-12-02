import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/drizzle/db";
import { messageRequest, prepaidWallets, quotaTopups, usageLedger, users } from "@/drizzle/schema";
import { createNativePayment, queryNativePayment, type VerifiedPayment } from "@/lib/payments/ltzf";
import { getPrepaidBalance } from "@/repository/prepaid-wallet";
import { listTopups, settleTopup, startTopup, syncTopup } from "@/repository/quota-topups";

vi.mock("@/lib/payments/ltzf", async (original) => ({
  ...(await original<typeof import("@/lib/payments/ltzf")>()),
  createNativePayment: vi.fn(),
  queryNativePayment: vi.fn(),
}));

describe.skipIf(!process.env.DSN)("account prepaid billing in PostgreSQL", () => {
  const qrUrl = "https://api.ltzf.cn/uploads/QRcode/wxpay/example.png";
  let userId: number;
  beforeEach(async () => {
    vi.stubEnv("LTZF_MCH_ID", "123456");
    vi.stubEnv("LTZF_KEY", "test-key");
    vi.stubEnv("LTZF_NOTIFY_URL", "https://example.com/api/payments/ltzf/notify");
    vi.stubEnv("LTZF_CNY_PER_USD", "7.25");
    vi.mocked(createNativePayment).mockResolvedValue(qrUrl);
    const [account] = await db
      .insert(users)
      .values({ name: `wallet-test-${randomUUID()}`, limitMonthlyUsd: "3.00" })
      .returning({ id: users.id });
    userId = account.id;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.delete(messageRequest).where(eq(messageRequest.userId, userId));
    await db.delete(usageLedger).where(eq(usageLedger.userId, userId));
    await db.delete(quotaTopups).where(eq(quotaTopups.userId, userId));
    await db.delete(prepaidWallets).where(eq(prepaidWallets.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
  });

  function payment(order: { orderNo: string; amountFen: number }): VerifiedPayment {
    return {
      orderNo: order.orderNo,
      amountFen: order.amountFen,
      merchantId: "123456",
      payNo: randomUUID(),
      providerOrderNo: randomUUID(),
    };
  }

  it("reuses an open QR, snapshots the rate and credits once across concurrent callbacks and reconciliation", async () => {
    const order = await startTopup(userId, 5, "Top-up");
    expect(order).toMatchObject({ status: "pending", amountFen: 3625, qrUrl });
    expect(await startTopup(userId, 5, "Top-up")).toEqual(order);
    expect(createNativePayment).toHaveBeenCalledTimes(1);
    await expect(startTopup(userId, 2, "Top-up")).rejects.toMatchObject({ code: "busy" });
    const receipt = payment(order);
    vi.stubEnv("LTZF_CNY_PER_USD", "8.01");
    vi.mocked(queryNativePayment).mockResolvedValue(receipt);
    expect(await getPrepaidBalance(userId)).toBeNull();
    await expect(syncTopup(userId + 1, order.orderNo)).rejects.toMatchObject({ code: "missing" });
    expect(queryNativePayment).not.toHaveBeenCalled();
    await Promise.all([
      settleTopup(receipt),
      settleTopup(receipt),
      syncTopup(userId, order.orderNo),
    ]);
    expect(await listTopups(userId)).toMatchObject({
      balanceUsd: "5.000000000000000",
      fenPerUsd: 801,
      orders: [{ status: "paid", qrUrl: null, amountFen: 3625 }],
    });
    await expect(settleTopup({ ...receipt, payNo: randomUUID() })).rejects.toMatchObject({
      code: "mismatch",
    });
    const next = await startTopup(userId, 2, "Top-up");
    await expect(
      settleTopup({ ...receipt, orderNo: next.orderNo, amountFen: next.amountFen })
    ).rejects.toThrow();
    expect(await getPrepaidBalance(userId)).toBe("5.000000000000000");
    await settleTopup(payment(next));
    expect(await getPrepaidBalance(userId)).toBe("7.000000000000000");
  });

  it("never switches an unpaid account, including failed checkouts, bad receipts or a disabled checkout", async () => {
    vi.mocked(createNativePayment).mockRejectedValueOnce(new Error("timeout"));
    await expect(startTopup(userId, 1, "Top-up")).rejects.toMatchObject({ code: "gateway" });
    const {
      orders: [order],
    } = await listTopups(userId);
    const receipt = payment(order);
    for (const override of [{ amountFen: 1 }, { merchantId: "another" }]) {
      await expect(settleTopup({ ...receipt, ...override })).rejects.toMatchObject({
        code: "mismatch",
      });
    }
    await expect(
      settleTopup({ ...receipt, orderNo: randomUUID().replaceAll("-", "") })
    ).rejects.toMatchObject({ code: "missing" });
    vi.mocked(queryNativePayment)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("offline"));
    expect((await syncTopup(userId, order.orderNo)).status).toBe("pending");
    await expect(syncTopup(userId, order.orderNo)).rejects.toMatchObject({ code: "gateway" });
    vi.stubEnv("LTZF_CNY_PER_USD", "");
    await expect(startTopup(userId, 1, "Top-up")).rejects.toMatchObject({ code: "disabled" });
    expect(await getPrepaidBalance(userId)).toBeNull();
    await db
      .update(quotaTopups)
      .set({ createdAt: new Date("2020-01-01") })
      .where(eq(quotaTopups.orderNo, order.orderNo));
    expect((await listTopups(userId)).orders[0].status).toBe("expired");
    await settleTopup(receipt);
    expect((await syncTopup(userId, order.orderNo)).status).toBe("paid");
  });

  it("charges actual cost deltas across keys and months and preserves debt and credit through cleanup", async () => {
    const topup = await startTopup(userId, 2, "Top-up");
    await settleTopup(payment(topup));
    const base = { userId, providerId: 1, key: "test-key-a", prepaidBilling: true };
    const [a, b] = await db
      .insert(messageRequest)
      .values([
        { ...base, createdAt: new Date("2026-01-31T23:59:59Z") },
        { ...base, key: "test-key-b", createdAt: new Date("2026-02-01T00:00:01Z") },
      ])
      .returning({ id: messageRequest.id });
    const update = (id: number, costUsd: string) =>
      db.update(messageRequest).set({ costUsd }).where(eq(messageRequest.id, id));
    await Promise.all([update(a.id, "0.123456789012345"), update(b.id, "0.20")]);
    await update(a.id, "0.123456789012345");
    expect(await getPrepaidBalance(userId)).toBe("1.676543210987655");
    await update(a.id, "0.01");
    await db.insert(messageRequest).values([
      { ...base, costUsd: "9.00", prepaidBilling: false },
      { ...base, costUsd: "9.00", isReplay: true },
      { ...base, costUsd: "9.00", blockedBy: "warmup" },
      { ...base, costUsd: "9.00", endpoint: "/v1/responses/compact" },
    ]);
    expect(await getPrepaidBalance(userId)).toBe("1.790000000000000");
    // Requests admitted with positive credit can settle after other requests have exhausted it.
    await update(b.id, "2.03");
    await db.update(users).set({ costResetAt: new Date() }).where(eq(users.id, userId));
    await db
      .delete(messageRequest)
      .where(and(eq(messageRequest.userId, userId), eq(messageRequest.prepaidBilling, true)));
    expect(await getPrepaidBalance(userId)).toBe("-0.040000000000000");
    await settleTopup(payment(await startTopup(userId, 1, "Top-up")));
    expect(await getPrepaidBalance(userId)).toBe("0.960000000000000");
  });
});
