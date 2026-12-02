import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { accepts } from "hono/accepts";
import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { defaultLocale, localeCookieName, locales } from "@/i18n/config";
import { type ResolvedAuth, requireAuth } from "@/lib/api/v1/_shared/auth-middleware";
import { PROBLEM_JSON_CONTENT_TYPE } from "@/lib/api/v1/_shared/constants";
import { createProblemJson } from "@/lib/api/v1/_shared/error-envelope";
import type { ProblemStatusCode } from "@/lib/api/v1/_shared/status-code-map";
import { IsoDateTimeStringSchema, ProblemJsonSchema } from "@/lib/api/v1/schemas/_common";
import { TopupError } from "@/lib/payments/types";

const orderNo = z
  .string()
  .length(32)
  .regex(/^[0-9a-f]{32}$/);
const creditUsd = z.number().int().min(1).max(1000);
const topupOrder = z.strictObject({
  orderNo,
  amountFen: z.number().int().positive(),
  creditUsd,
  status: z.enum(["pending", "paid", "expired"]),
  qrUrl: z.string().nullable(),
  createdAt: IsoDateTimeStringSchema,
});
const topupOverview = z.strictObject({
  fenPerUsd: z.number().int().positive().nullable(),
  balanceUsd: z.string().nullable(),
  orders: z.array(topupOrder),
});
const createTopupBody = z.strictObject({ creditUsd });
const emptyQuery = z.strictObject({});

const errorStatuses = {
  disabled: 503,
  busy: 409,
  missing: 404,
  gateway: 503,
  mismatch: 409,
} as const satisfies Record<TopupError["code"], ProblemStatusCode>;

function topupProblem<S extends ProblemStatusCode>(c: Context, status: S, errorCode?: string) {
  return c.json(createProblemJson({ status, instance: c.req.path, errorCode }), status, {
    "Content-Type": PROBLEM_JSON_CONTENT_TYPE,
  });
}

async function runTopup<T extends Response>(c: Context, operation: (userId: number) => Promise<T>) {
  const auth: ResolvedAuth = c.get("auth");
  const userId = auth.session?.user.id ?? 0;
  if (userId < 1) return topupProblem(c, 403, "topup.user_required");

  try {
    return await operation(userId);
  } catch (error) {
    if (error instanceof TopupError) {
      return topupProblem(c, errorStatuses[error.code], `topup.${error.code}`);
    }
    return topupProblem(c, 500);
  }
}

const requireJson = createMiddleware(async (c, next) => {
  const mediaType = c.req.header("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") return topupProblem(c, 415);
  try {
    await c.req.json();
  } catch {
    return topupProblem(c, 400, "request.malformed_json");
  }
  await next();
});

async function hasRequestBody(request: Request): Promise<boolean> {
  const reader = request.body?.getReader();
  if (!reader) return false;

  try {
    // Next.js can supply an empty stream even when a POST has no payload.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (value.byteLength > 0) {
        void reader.cancel().catch(() => {});
        return true;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function problemResponse(description: string) {
  return { description, content: { "application/problem+json": { schema: ProblemJsonSchema } } };
}

const problemResponses = {
  400: problemResponse("Invalid request."),
  401: problemResponse("Authentication required."),
  403: problemResponse("Access denied."),
  404: problemResponse("Top-up resource not found."),
  409: problemResponse("Top-up conflict."),
  500: problemResponse("Internal server error."),
  503: problemResponse("Top-ups or the payment provider are unavailable."),
};

const routeOptions = {
  tags: ["Me"],
  "x-required-access": "read",
  security: [{ cookieAuth: [] }, { bearerAuth: [] }, { apiKeyAuth: [] }] as Array<
    Record<string, string[]>
  >,
};

export function registerTopupRoutes(router: OpenAPIHono) {
  router.openapi(
    createRoute({
      ...routeOptions,
      method: "get",
      path: "/me/top-ups",
      summary: "List the current user's top-ups and balance",
      description:
        "Returns checkout pricing, the shared USD balance and the ten most recent orders for the authenticated account.",
      middleware: requireAuth("read", { acceptUserApiKeyHeader: true }),
      request: { query: emptyQuery },
      responses: {
        ...problemResponses,
        200: {
          description: "Top-up overview.",
          content: { "application/json": { schema: topupOverview } },
        },
      },
    }),
    (c) =>
      runTopup(c, async (userId) => {
        const { listTopups } = await import("@/repository/quota-topups");
        return c.json(await listTopups(userId), 200);
      })
  );

  router.openapi(
    createRoute({
      ...routeOptions,
      method: "post",
      path: "/me/top-ups",
      summary: "Create a top-up for the current user",
      description:
        "Creates an LTZF WeChat QR order at the configured CNY price. Confirmed payment credits the authenticated account.",
      middleware: [requireAuth("read", { acceptUserApiKeyHeader: true }), requireJson],
      request: {
        query: emptyQuery,
        body: { required: true, content: { "application/json": { schema: createTopupBody } } },
      },
      responses: {
        ...problemResponses,
        415: problemResponse("Request content type must be application/json."),
        201: {
          description: "Created top-up order.",
          content: { "application/json": { schema: topupOrder } },
        },
      },
    }),
    (c) =>
      runTopup(c, async (userId) => {
        const { getTranslations } = await import("next-intl/server");
        const cookieLocale = getCookie(c, localeCookieName);
        const locale =
          locales.find((supported) => supported === cookieLocale) ??
          accepts(c, { header: "Accept-Language", supports: [...locales], default: defaultLocale });
        const t = await getTranslations({ locale, namespace: "myUsage.topUp" });
        const { startTopup } = await import("@/repository/quota-topups");
        return c.json(await startTopup(userId, c.req.valid("json").creditUsd, t("product")), 201);
      })
  );

  router.openapi(
    createRoute({
      ...routeOptions,
      method: "post",
      path: "/me/top-ups/{orderNo}/sync",
      summary: "Refresh the payment status of the current user's top-up",
      description:
        "Looks up an order owned by this account with LTZF and credits a confirmed payment once.",
      middleware: requireAuth("read", { acceptUserApiKeyHeader: true }),
      request: {
        query: emptyQuery,
        params: z.strictObject({
          orderNo: orderNo.openapi({ param: { name: "orderNo", in: "path" } }),
        }),
      },
      responses: {
        ...problemResponses,
        200: {
          description: "Refreshed top-up order.",
          content: { "application/json": { schema: topupOrder } },
        },
      },
    }),
    (c) =>
      runTopup(c, async (userId) => {
        if (await hasRequestBody(c.req.raw))
          return topupProblem(c, 400, "request.validation_failed");
        const { syncTopup } = await import("@/repository/quota-topups");
        return c.json(await syncTopup(userId, c.req.valid("param").orderNo), 200);
      })
  );
}
