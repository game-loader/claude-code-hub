import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { requireAuth } from "@/lib/api/v1/_shared/auth-middleware";
import { withNoStoreHeaders } from "@/lib/api/v1/_shared/cache-control";
import { PROBLEM_JSON_CONTENT_TYPE } from "@/lib/api/v1/_shared/constants";
import { createProblemJson } from "@/lib/api/v1/_shared/error-envelope";
import type { ProblemStatusCode } from "@/lib/api/v1/_shared/status-code-map";
import { ProblemJsonSchema } from "@/lib/api/v1/schemas/_common";
import {
  LtzfSettingsError,
  type LtzfSettingsUpdate,
  type LtzfSettingsView,
} from "@/lib/payments/ltzf-settings-types";

const fields = {
  enabled: z.boolean().describe("Whether LTZF WeChat prepaid billing is enabled."),
  merchantId: z.string().describe("LTZF merchant identifier."),
  notifyUrl: z.string().describe("Public URL that receives LTZF payment notifications."),
  cnyPerUsd: z.string().describe("Decimal CNY price per USD of prepaid balance."),
};
const viewSchema = z.object({
  ...fields,
  source: z.enum(["environment", "database"]).describe("Source of the current LTZF settings."),
  hasSecret: z.boolean().describe("Whether a signing key is configured."),
}) satisfies z.ZodType<LtzfSettingsView>;
const updateSchema = z.strictObject({
  ...fields,
  secret: z.string().optional().openapi({
    description: "Replacement LTZF signing key. Omit or leave blank to keep the existing key.",
    writeOnly: true,
  }),
}) satisfies z.ZodType<LtzfSettingsUpdate>;

function problem<S extends ProblemStatusCode>(c: Context, status: S, errorCode?: string) {
  return c.json(createProblemJson({ status, instance: c.req.path, errorCode }), status, {
    "Content-Type": PROBLEM_JSON_CONTENT_TYPE,
  });
}

function settingsProblem(c: Context, error: unknown) {
  if (error instanceof LtzfSettingsError) {
    const status = error.reason === "storage_key_unavailable" ? 503 : 400;
    return problem(c, status, `ltzf_settings.${error.reason}`);
  }
  return problem(c, 500);
}

const noStore = createMiddleware(async (c, next) => {
  await next();
  withNoStoreHeaders(c.res.headers);
});

const requireJson = createMiddleware(async (c, next) => {
  const contentType = c.req.header("content-type") ?? "";
  if (!/^application\/json(?:;\s*[a-z0-9-]+=[^;]+)*$/i.test(contentType)) {
    return problem(c, 415);
  }
  try {
    await c.req.json();
  } catch {
    return problem(c, 400, "request.malformed_json");
  }
  await next();
});

function problemResponse(description: string) {
  return { description, content: { "application/problem+json": { schema: ProblemJsonSchema } } };
}

const responses = {
  200: {
    description: "LTZF settings with the signing key represented only by its presence.",
    content: { "application/json": { schema: viewSchema } },
  },
  400: problemResponse("Invalid LTZF settings or request body."),
  401: problemResponse("Authentication required."),
  403: problemResponse("Admin access required or cookie CSRF token invalid."),
  500: problemResponse("LTZF settings could not be loaded or saved."),
  503: problemResponse("Signing key storage is unavailable."),
};

const routeOptions = {
  path: "/system/settings/ltzf" as const,
  tags: ["System"],
  "x-required-access": "admin",
  security: [{ cookieAuth: [] }, { bearerAuth: [] }, { apiKeyAuth: [] }] as Array<
    Record<string, string[]>
  >,
};

export function registerLtzfSettingsRoutes(router: OpenAPIHono) {
  router.openapi(
    createRoute({
      ...routeOptions,
      method: "get",
      summary: "Get LTZF prepaid billing settings",
      description:
        "Returns the active LTZF WeChat settings and whether a signing key is configured.",
      middleware: [noStore, requireAuth("admin")],
      responses,
    }),
    async (c) => {
      try {
        const { getAdminLtzfSettings } = await import("@/repository/ltzf-settings");
        return c.json(viewSchema.parse(await getAdminLtzfSettings()), 200);
      } catch (error) {
        return settingsProblem(c, error);
      }
    }
  );

  router.openapi(
    createRoute({
      ...routeOptions,
      method: "put",
      summary: "Update LTZF prepaid billing settings",
      description:
        "Saves the LTZF WeChat configuration for prepaid billing. An omitted or blank signing key keeps the existing key.",
      middleware: [noStore, requireAuth("admin"), requireJson],
      request: {
        body: { required: true, content: { "application/json": { schema: updateSchema } } },
      },
      responses: {
        ...responses,
        415: problemResponse("Request content type must be application/json."),
      },
    }),
    async (c) => {
      const { secret, ...fields } = c.req.valid("json");
      const input: LtzfSettingsUpdate = secret?.trim() ? { ...fields, secret } : fields;
      const { emitActionAudit } = await import("@/lib/audit/emit");
      const audit = {
        category: "system_settings",
        action: "system_settings.update",
        targetType: "system_settings",
        targetName: "LTZF",
      } as const;

      try {
        const { saveAdminLtzfSettings } = await import("@/repository/ltzf-settings");
        const view = viewSchema.parse(await saveAdminLtzfSettings(input));
        emitActionAudit({ ...audit, success: true });
        return c.json(view, 200);
      } catch (error) {
        emitActionAudit({ ...audit, success: false, errorMessage: "UPDATE_FAILED" });
        return settingsProblem(c, error);
      }
    },
    (result, c) => {
      // Zod's unknown-key messages can include user-supplied field names.
      if (!result.success) return problem(c, 400, "request.validation_failed");
    }
  );
}
