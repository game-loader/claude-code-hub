// @vitest-environment node

import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { buildOpenApiDocument } from "@/app/api/v1/_root/document";
import { systemRouter } from "@/app/api/v1/resources/system/router";
import { CSRF_HEADER } from "@/lib/api/v1/_shared/constants";
import { createCsrfToken } from "@/lib/api/v1/_shared/csrf";
import type { AuthSession } from "@/lib/auth";
import "@/lib/auth-session-storage.node";
import { logger } from "@/lib/logger";
import {
  LtzfSettingsError,
  type LtzfSettingsUpdate,
  type LtzfSettingsView,
} from "@/lib/payments/ltzf-settings-types";

const mocks = vi.hoisted(() => ({
  validateAuthToken: vi.fn(),
  isApiKeyAdminAccessEnabled: vi.fn(),
  getAdminLtzfSettings: vi.fn(),
  saveAdminLtzfSettings: vi.fn(),
  createAuditLogAsync: vi.fn(),
}));

vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  validateAuthToken: mocks.validateAuthToken,
  getSessionTokenMode: () => "legacy",
}));
vi.mock("@/lib/config/config", () => ({ config: { auth: { adminToken: "global-admin-token" } } }));
vi.mock("@/lib/config/env.schema", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config/env.schema")>()),
  isApiKeyAdminAccessEnabled: mocks.isApiKeyAdminAccessEnabled,
}));
vi.mock("@/repository/ltzf-settings", () => ({
  getAdminLtzfSettings: mocks.getAdminLtzfSettings,
  saveAdminLtzfSettings: mocks.saveAdminLtzfSettings,
}));
vi.mock("@/repository/audit-log", () => ({ createAuditLogAsync: mocks.createAuditLogAsync }));

const app = new OpenAPIHono().basePath("/api/v1").route("/", systemRouter);
const path = "/api/v1/system/settings/ltzf";
const bearer = { Authorization: "Bearer global-admin-token" };
const cookie = { Cookie: "auth-token=admin-browser-session" };
const userId = 17;
const userAgent = "ltzf-admin-settings-test";
const secret = "fixture-ltzf-signing-key";
const update = {
  enabled: true,
  merchantId: "1234",
  notifyUrl: "https://hub.example/api/payments/ltzf/notify",
  cnyPerUsd: "7.10",
} satisfies LtzfSettingsUpdate;
const view = { ...update, source: "database", hasSecret: true } satisfies LtzfSettingsView;
const audit = {
  actionCategory: "system_settings",
  actionType: "system_settings.update",
  targetType: "system_settings",
  targetName: "LTZF",
  beforeValue: null,
  afterValue: null,
};

function put(body: unknown, headers: Record<string, string> = bearer) {
  return app.request(path, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "User-Agent": userAgent, ...headers },
    body: JSON.stringify(body),
  });
}

async function expectProblem(response: Response, status: number, errorCode: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toBe("application/problem+json");
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  expect(await response.json()).toMatchObject({ status, errorCode, instance: path });
}

describe("LTZF admin settings REST routes", () => {
  beforeEach(() => {
    const admin = { user: { id: userId, role: "admin" }, key: { id: 42 } } as AuthSession;
    const user = { user: { id: 18, role: "user" }, key: { id: 43 } } as AuthSession;
    mocks.validateAuthToken.mockImplementation((token: string) => {
      switch (token) {
        case "global-admin-token":
        case "admin-browser-session":
        case "admin-api-key":
          return admin;
        case "ordinary-user":
          return user;
        default:
          return null;
      }
    });
    mocks.isApiKeyAdminAccessEnabled.mockReturnValue(false);
    mocks.getAdminLtzfSettings.mockResolvedValue(view);
    mocks.saveAdminLtzfSettings.mockResolvedValue(view);
  });

  test.each(["GET", "PUT"])("enforces admin access on %s", async (method) => {
    await expectProblem(await app.request(path, { method }), 401, "auth.missing");
    await expectProblem(
      await app.request(path, { method, headers: { Authorization: "Bearer unknown" } }),
      401,
      "auth.invalid"
    );
    await expectProblem(
      await app.request(path, { method, headers: { Cookie: "auth-token=ordinary-user" } }),
      403,
      "auth.forbidden"
    );
    expect(mocks.validateAuthToken).toHaveBeenCalledWith("ordinary-user", {
      allowReadOnlyAccess: false,
    });
    expect(mocks.getAdminLtzfSettings).not.toHaveBeenCalled();
    expect(mocks.saveAdminLtzfSettings).not.toHaveBeenCalled();
    expect(mocks.createAuditLogAsync).not.toHaveBeenCalled();
  });

  test("respects the global admin API key gate", async () => {
    const headers = { "X-Api-Key": "admin-api-key" };
    await expectProblem(await app.request(path, { headers }), 403, "auth.api_key_admin_disabled");
    mocks.isApiKeyAdminAccessEnabled.mockReturnValue(true);
    expect((await app.request(path, { headers })).status).toBe(200);
    expect(mocks.getAdminLtzfSettings).toHaveBeenCalledTimes(1);
  });

  test("returns only the settings view on a cookie read", async () => {
    const current = { ...view, source: "environment", enabled: false };
    mocks.getAdminLtzfSettings.mockResolvedValue({ ...current, secret, encryptedSecret: secret });

    const response = await app.request(path, { headers: cookie });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toEqual(current);
    expect(mocks.createAuditLogAsync).not.toHaveBeenCalled();
  });

  test("requires cookie CSRF and audits a successful update without retaining input", async () => {
    const body = { ...update, secret };
    await expectProblem(await put(body, cookie), 403, "auth.csrf_invalid");
    const wrongToken = createCsrfToken({ authToken: "other-session", userId });
    await expectProblem(
      await put(body, { ...cookie, [CSRF_HEADER]: wrongToken ?? "" }),
      403,
      "auth.csrf_invalid"
    );
    expect(mocks.saveAdminLtzfSettings).not.toHaveBeenCalled();
    expect(mocks.createAuditLogAsync).not.toHaveBeenCalled();

    mocks.saveAdminLtzfSettings.mockResolvedValue({ ...view, secret, encryptedSecret: secret });
    const csrf = createCsrfToken({ authToken: "admin-browser-session", userId });
    const response = await put(body, { ...cookie, [CSRF_HEADER]: csrf ?? "" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toEqual(view);
    expect(mocks.saveAdminLtzfSettings).toHaveBeenCalledExactlyOnceWith(body);
    expect(mocks.createAuditLogAsync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...audit,
        operatorUserId: userId,
        userAgent,
        success: true,
        errorMessage: null,
      })
    );
    expect(JSON.stringify(mocks.createAuditLogAsync.mock.calls)).not.toContain(secret);
  });

  test.each([undefined, "", " \t "])("preserves the key when secret is %j", async (value) => {
    const response = await put(
      { ...update, secret: value },
      {
        ...bearer,
        "Content-Type": "application/json; charset=UTF-8",
      }
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(view);
    expect(mocks.saveAdminLtzfSettings).toHaveBeenCalledExactlyOnceWith(update);
  });

  test.each([
    {},
    [],
    { ...update, enabled: "true" },
    { ...update, cnyPerUsd: 7.1 },
    {
      ...update,
      secret: { nested: secret },
    },
    { ...update, [secret]: "unexpected field" },
  ])("rejects invalid JSON shapes without echoing fields", async (body) => {
    const response = await put(body);
    expect(await response.clone().text()).not.toContain(secret);
    await expectProblem(response, 400, "request.validation_failed");
    expect(mocks.saveAdminLtzfSettings).not.toHaveBeenCalled();
    expect(mocks.createAuditLogAsync).not.toHaveBeenCalled();
  });

  test.each([undefined, "text/plain", "application/json-extra", "application/json; invalid"])(
    "rejects unsupported content type %j",
    async (contentType) => {
      const headers: Record<string, string> = { ...bearer };
      if (contentType) headers["Content-Type"] = contentType;
      const response = await app.request(path, {
        method: "PUT",
        headers,
        body: new TextEncoder().encode(JSON.stringify(update)),
      });
      await expectProblem(response, 415, "request.unsupported_media_type");
      expect(mocks.saveAdminLtzfSettings).not.toHaveBeenCalled();
    }
  );

  test("rejects malformed JSON without exposing its contents", async () => {
    const response = await app.request(path, {
      method: "PUT",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: `{"secret":"${secret}`,
    });
    expect(await response.clone().text()).not.toContain(secret);
    await expectProblem(response, 400, "request.malformed_json");
    expect(mocks.saveAdminLtzfSettings).not.toHaveBeenCalled();
  });

  test.each([
    ["invalid_merchant", 400],
    ["invalid_callback", 400],
    ["invalid_price", 400],
    ["secret_required", 400],
    ["invalid_secret", 400],
    ["storage_key_unavailable", 503],
  ] as const)(
    "maps %s to a stable problem and a metadata-only failure audit",
    async (reason, status) => {
      mocks.saveAdminLtzfSettings.mockRejectedValue(
        Object.assign(new LtzfSettingsError(reason), { message: secret })
      );

      const response = await put({ ...update, secret });
      expect(await response.clone().text()).not.toContain(secret);
      await expectProblem(response, status, `ltzf_settings.${reason}`);
      expect(mocks.createAuditLogAsync).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...audit, success: false, errorMessage: "UPDATE_FAILED" })
      );
      expect(JSON.stringify(mocks.createAuditLogAsync.mock.calls)).not.toContain(secret);
    }
  );

  test("keeps unexpected repository errors out of responses, audit records, and logs", async () => {
    const loggerError = vi.spyOn(logger, "error");
    const consoleError = vi.spyOn(console, "error");
    const error = new Error(`Private query and input: ${secret}`);
    mocks.getAdminLtzfSettings.mockRejectedValue(error);
    mocks.saveAdminLtzfSettings.mockRejectedValue(error);

    for (const response of [await app.request(path, { headers: bearer }), await put(update)]) {
      expect(await response.clone().text()).not.toContain(secret);
      await expectProblem(response, 500, "internal.error");
    }
    expect(mocks.getAdminLtzfSettings).toHaveBeenCalledTimes(1);
    expect(mocks.saveAdminLtzfSettings).toHaveBeenCalledExactlyOnceWith(update);
    expect(mocks.createAuditLogAsync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...audit, success: false, errorMessage: "UPDATE_FAILED" })
    );
    expect(loggerError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  test("documents both routes as admin-only with an optional write-only signing key", () => {
    const routes = buildOpenApiDocument(app).paths?.[path];
    expect(routes?.get).toMatchObject({ "x-required-access": "admin" });
    expect(routes?.put).toMatchObject({
      "x-required-access": "admin",
      parameters: expect.arrayContaining([expect.objectContaining({ name: CSRF_HEADER })]),
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: { additionalProperties: false, properties: { secret: { writeOnly: true } } },
          },
        },
      },
    });
    const request = routes?.put?.requestBody;
    if (!request || !("content" in request)) throw new Error("Missing LTZF PUT request body");
    const { schema, examples } = request.content["application/json"];
    expect(schema).toMatchObject({ required: ["enabled", "merchantId", "notifyUrl", "cnyPerUsd"] });
    expect(JSON.stringify(examples)).not.toContain('"secret"');
    for (const result of [routes?.get, routes?.put]) {
      expect(result?.responses["200"]).toMatchObject({
        content: {
          "application/json": { schema: { properties: { hasSecret: { type: "boolean" } } } },
        },
      });
      expect(JSON.stringify(result?.responses["200"])).not.toContain('"secret"');
    }
  });
});
