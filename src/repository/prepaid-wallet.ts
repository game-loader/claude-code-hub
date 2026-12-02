import "server-only";

import { eq } from "drizzle-orm";
import { db } from "@/drizzle/db";
import { prepaidWallets } from "@/drizzle/schema";

/** The billing decision must see committed debits and payments from every key and worker. */
export async function getPrepaidBalance(userId: number): Promise<string | null> {
  const [wallet] = await db
    .select({ balance: prepaidWallets.balanceUsd })
    .from(prepaidWallets)
    .where(eq(prepaidWallets.userId, userId));
  return wallet?.balance ?? null;
}
