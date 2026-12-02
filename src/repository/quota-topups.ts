import "server-only";

import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/drizzle/db";
import { prepaidWallets, quotaTopups, users } from "@/drizzle/schema";
import { createNativePayment, queryNativePayment, type VerifiedPayment } from "@/lib/payments/ltzf";
import { TopupError, type TopupOrder, type TopupOverview } from "@/lib/payments/types";
import { getActiveLtzfCheckout, getLtzfMerchantForOrder } from "./ltzf-settings";
import { getPrepaidBalance } from "./prepaid-wallet";

type Row = typeof quotaTopups.$inferSelect;
const QR_LIFETIME_MS = 10 * 60_000;

function presentOrder(row: Row): TopupOrder {
  const expired = Date.now() - row.createdAt.getTime() >= QR_LIFETIME_MS;
  const status = row.paidAt ? "paid" : expired ? "expired" : "pending";
  return {
    orderNo: row.orderNo,
    creditUsd: row.creditUsd,
    amountFen: row.amountFen,
    createdAt: row.createdAt.toISOString(),
    status,
    qrUrl: status === "pending" ? row.qrUrl : null,
  };
}

export async function listTopups(userId: number): Promise<TopupOverview> {
  const history = db
    .select()
    .from(quotaTopups)
    .where(eq(quotaTopups.userId, userId))
    .orderBy(desc(quotaTopups.createdAt))
    .limit(10);
  const [balanceUsd, rows, checkout] = await Promise.all([
    getPrepaidBalance(userId),
    history,
    getActiveLtzfCheckout(),
  ]);
  return {
    fenPerUsd: checkout?.fenPerUsd ?? null,
    balanceUsd,
    orders: rows.map(presentOrder),
  };
}

export async function startTopup(
  userId: number,
  creditUsd: number,
  description: string
): Promise<TopupOrder> {
  const config = await getActiveLtzfCheckout();
  if (!config) throw new TopupError("disabled");
  if (!Number.isSafeInteger(creditUsd) || creditUsd < 1 || creditUsd > 1000)
    throw new TopupError("mismatch");
  const amountFen = config.fenPerUsd * creditUsd;
  // Serialize checkout creation for the same account. Release the lock before contacting LTZF.
  const order = await db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .for("update");
    if (!user) throw new TopupError("missing");
    const [last] = await tx
      .select()
      .from(quotaTopups)
      .where(eq(quotaTopups.userId, userId))
      .orderBy(desc(quotaTopups.createdAt))
      .limit(1);
    if (last && !last.paidAt) {
      const age = Date.now() - last.createdAt.getTime();
      if (
        age < QR_LIFETIME_MS &&
        last.qrUrl &&
        last.amountFen === amountFen &&
        last.creditUsd === creditUsd &&
        last.merchantId === config.merchantId
      )
        return last;
      if (age < 5000) throw new TopupError("busy");
    }
    const [created] = await tx
      .insert(quotaTopups)
      .values({
        userId,
        creditUsd,
        amountFen,
        merchantId: config.merchantId,
        orderNo: randomUUID().replaceAll("-", ""),
      })
      .returning();
    return created;
  });
  if (order.qrUrl) return presentOrder(order);

  let qrUrl: string;
  try {
    qrUrl = await createNativePayment(config, { orderNo: order.orderNo, amountFen, description });
  } catch {
    // Keep the order: a timeout does not establish whether the provider received it.
    throw new TopupError("gateway");
  }
  const [saved] = await db
    .update(quotaTopups)
    .set({ qrUrl })
    .where(eq(quotaTopups.orderNo, order.orderNo))
    .returning();
  return presentOrder(saved);
}

/** Callback and authenticated merchant lookup use the same locked transition and price snapshot. */
export async function settleTopup(payment: VerifiedPayment): Promise<TopupOrder> {
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(quotaTopups)
      .where(eq(quotaTopups.orderNo, payment.orderNo))
      .for("update");
    if (!order) throw new TopupError("missing");
    if (order.merchantId !== payment.merchantId || order.amountFen !== payment.amountFen) {
      throw new TopupError("mismatch");
    }
    if (order.paidAt) {
      if (order.payNo !== payment.payNo || order.providerOrderNo !== payment.providerOrderNo) {
        throw new TopupError("mismatch");
      }
      return presentOrder(order);
    }
    const [paid] = await tx
      .update(quotaTopups)
      .set({
        paidAt: sql`now()`,
        payNo: payment.payNo,
        providerOrderNo: payment.providerOrderNo,
      })
      .where(eq(quotaTopups.orderNo, order.orderNo))
      .returning();
    await tx
      .insert(prepaidWallets)
      .values({ userId: order.userId, balanceUsd: String(order.creditUsd) })
      .onConflictDoUpdate({
        target: prepaidWallets.userId,
        set: {
          balanceUsd: sql`${prepaidWallets.balanceUsd} + ${order.creditUsd}`,
        },
      });
    return presentOrder(paid);
  });
}

export async function syncTopup(userId: number, orderNo: string): Promise<TopupOrder> {
  const [order] = await db
    .select()
    .from(quotaTopups)
    .where(and(eq(quotaTopups.orderNo, orderNo), eq(quotaTopups.userId, userId)));
  if (!order) throw new TopupError("missing");
  if (order.paidAt) return presentOrder(order);
  const merchant = await getLtzfMerchantForOrder(order.merchantId);
  if (!merchant) throw new TopupError("disabled");
  let payment: VerifiedPayment | null;
  try {
    payment = await queryNativePayment(merchant, orderNo);
  } catch {
    throw new TopupError("gateway");
  }
  if (payment && payment.orderNo !== orderNo) throw new TopupError("mismatch");
  return payment ? settleTopup(payment) : presentOrder(order);
}
