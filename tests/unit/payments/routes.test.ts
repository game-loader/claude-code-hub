// @vitest-environment node

import { createHash } from "node:crypto";
import { OpenAPIHono } from "@hono/zod-openapi";
import en from "@messages/en/myUsage.json";
import ja from "@messages/ja/myUsage.json";
import ru from "@messages/ru/myUsage.json";
import zhCN from "@messages/zh-CN/myUsage.json";
import zhTW from "@messages/zh-TW/myUsage.json";
import { createTranslator } from "next-intl";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { POST as notify } from "@/app/api/payments/ltzf/notify/route";
import { meRouter } from "@/app/api/v1/resources/me/router";
import { type Locale, locales } from "@/i18n/config";
import { CSRF_HEADER } from "@/lib/api/v1/_shared/constants";
import { createCsrfToken } from "@/lib/api/v1/_shared/csrf";
import { TopupError, type TopupOrder, type TopupOverview } from "@/lib/payments/types";

const mocks = vi.hoisted(() => ({
  listTopups: vi.fn(),
  startTopup: vi.fn(),
  syncTopup: vi.fn(),
  settleTopup: vi.fn(),
  getLtzfMerchantForOrder: vi.fn(),
  validateAuthToken: vi.fn(),
  validateKey: vi.fn(),
  getTranslations: vi.fn(),
}));

vi.mock("@/repository/quota-topups", () => ({
  listTopups: mocks.listTopups,
  startTopup: mocks.startTopup,
  syncTopup: mocks.syncTopup,
  settleTopup: mocks.settleTopup,
}));
vi.mock("@/repository/ltzf-settings", () => ({
  getLtzfMerchantForOrder: mocks.getLtzfMerchantForOrder,
}));
vi.mock("next-intl/server", () => ({ getTranslations: mocks.getTranslations }));
vi.mock("@/lib/auth", () => ({
  AUTH_COOKIE_NAME: "auth-token",
  validateAuthToken: mocks.validateAuthToken,
  validateKey: mocks.validateKey,
  detectSessionTokenKind: () => "legacy",
  getSessionTokenMode: () => "legacy",
  runWithAuthSession: (_session: unknown, callback: () => unknown) => callback(),
}));
vi.mock("@/lib/ip", () => ({ getClientIp: () => null }));

const userId = 17;
const orderNo = "59fa09e39efb4ba7bbc4aa74ee643cc8";
const order: TopupOrder = {
  orderNo,
  amountFen: 3550,
  creditUsd: 5,
  status: "pending",
  qrUrl: "https://api.ltzf.cn/qr/payment",
  createdAt: "2026-12-02T01:00:00.000Z",
};
const paidOrder: TopupOrder = { ...order, status: "paid", qrUrl: null };
const overview: TopupOverview = { fenPerUsd: 710, balanceUsd: "1.50", orders: [order] };
const messages = { "zh-CN": zhCN, "zh-TW": zhTW, en, ja, ru };

const app = new OpenAPIHono().basePath("/api/v1").route("/", meRouter);
const ordersPath = "/api/v1/me/top-ups";
const syncPath = `${ordersPath}/${orderNo}/sync`;
const apiKey = { "X-Api-Key": "api-key" };
const cookie = { Cookie: "auth-token=browser-token" };

function createOrder(body: unknown, headers: Record<string, string> = apiKey) {
  return app.request(ordersPath, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function expectProblem(response: Response, status: number, errorCode: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await response.json()).toMatchObject({ status, errorCode });
}

describe("management top-up routes", () => {
  beforeEach(() => {
    vi.stubEnv("ADMIN_TOKEN", "synthetic-admin-token");
    mocks.validateAuthToken.mockImplementation((token: string) => {
      if (token === "synthetic-admin-token") return { user: { id: -1, role: "admin" } };
      return { user: { id: userId, role: "user" }, key: { id: 82, canLoginWebUi: false } };
    });
    mocks.validateKey.mockImplementation((token) =>
      token === "api-key"
        ? { user: { id: userId, role: "user" }, key: { id: 82, canLoginWebUi: false } }
        : null
    );
    mocks.getTranslations.mockImplementation(
      ({ locale, namespace }: { locale: Locale; namespace: "myUsage.topUp" }) =>
        createTranslator({ locale, namespace, messages: { myUsage: messages[locale] } })
    );
    mocks.listTopups.mockResolvedValue(overview);
    mocks.startTopup.mockResolvedValue(order);
    mocks.syncTopup.mockResolvedValue(paidOrder);
  });

  afterEach(() => vi.unstubAllEnvs());

  test.each([
    ["GET", ordersPath],
    ["POST", ordersPath],
    ["POST", syncPath],
  ])("requires read authentication for %s %s", async (method, path) => {
    await expectProblem(await app.request(path, { method }), 401, "auth.missing");
    expect(mocks.validateAuthToken).not.toHaveBeenCalled();
  });

  test("accepts an explicit API key independently of browser session mode", async () => {
    mocks.validateAuthToken.mockResolvedValue(null);
    expect((await createOrder({ creditUsd: 1 }, apiKey)).status).toBe(201);
    await expectProblem(
      await createOrder({ creditUsd: 1 }, { "X-Api-Key": "invalid" }),
      401,
      "auth.invalid"
    );
    await expectProblem(
      await createOrder({ creditUsd: 1 }, { Cookie: "auth-token=api-key" }),
      401,
      "auth.invalid"
    );
  });

  test("returns the authenticated user's overview with checkout disabled", async () => {
    const disabled = { ...overview, fenPerUsd: null };
    mocks.listTopups.mockResolvedValue(disabled);
    const response = await app.request(ordersPath, { headers: cookie });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(disabled);
    expect(mocks.listTopups).toHaveBeenCalledExactlyOnceWith(userId);
  });

  test("rejects a synthetic admin for list, create, and sync", async () => {
    const headers = { Authorization: "Bearer synthetic-admin-token" };
    await expectProblem(await app.request(ordersPath, { headers }), 403, "topup.user_required");
    await expectProblem(await createOrder({ creditUsd: 5 }, headers), 403, "topup.user_required");
    await expectProblem(
      await app.request(syncPath, { method: "POST", headers }),
      403,
      "topup.user_required"
    );
    expect(mocks.listTopups).not.toHaveBeenCalled();
    expect(mocks.startTopup).not.toHaveBeenCalled();
    expect(mocks.syncTopup).not.toHaveBeenCalled();
  });

  test.each(locales)("creates a top-up with the %s product description", async (locale) => {
    const response = await createOrder({ creditUsd: 5 }, { ...apiKey, "Accept-Language": locale });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(order);
    expect(mocks.validateKey).toHaveBeenCalledWith("api-key", { allowReadOnlyAccess: true });
    expect(mocks.startTopup).toHaveBeenCalledExactlyOnceWith(
      userId,
      5,
      messages[locale].topUp.product
    );
  });

  test("uses a browser's locale cookie and requires a valid CSRF token on both writes", async () => {
    await expectProblem(await createOrder({ creditUsd: 5 }, cookie), 403, "auth.csrf_invalid");
    await expectProblem(
      await app.request(syncPath, {
        method: "POST",
        headers: { ...cookie, [CSRF_HEADER]: "invalid" },
      }),
      403,
      "auth.csrf_invalid"
    );
    expect(mocks.startTopup).not.toHaveBeenCalled();
    expect(mocks.syncTopup).not.toHaveBeenCalled();

    const csrf = createCsrfToken({ authToken: "browser-token", userId });
    const headers = {
      Cookie: "auth-token=browser-token; NEXT_LOCALE=ja",
      [CSRF_HEADER]: csrf ?? "",
      "Accept-Language": "en",
    };
    expect((await createOrder({ creditUsd: 5 }, headers)).status).toBe(201);
    expect(mocks.startTopup).toHaveBeenCalledExactlyOnceWith(userId, 5, ja.topUp.product);
    const synced = await app.request(syncPath, { method: "POST", headers });
    expect(synced.status).toBe(200);
    expect(await synced.json()).toEqual(paidOrder);
    expect(mocks.syncTopup).toHaveBeenCalledExactlyOnceWith(userId, orderNo);
  });

  test.each([1, 1000])("accepts the credit limit %s", async (creditUsd) => {
    expect((await createOrder({ creditUsd })).status).toBe(201);
    expect(mocks.startTopup).toHaveBeenCalledExactlyOnceWith(userId, creditUsd, zhCN.topUp.product);
  });

  test("allows sync when the server supplies an empty request stream", async () => {
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: apiKey,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array());
          controller.close();
        },
      }),
      duplex: "half",
    };
    const response = await app.request(syncPath, init);

    expect(response.status).toBe(200);
    expect(mocks.syncTopup).toHaveBeenCalledExactlyOnceWith(userId, orderNo);
  });

  test.each([
    {},
    { creditUsd: 0 },
    { creditUsd: 1001 },
    { creditUsd: 1.25 },
    { creditUsd: "5" },
    { creditUsd: 5, userId: 9 },
    { creditUsd: 5, keyId: 9 },
    { creditUsd: 5, amountFen: 1 },
    { creditUsd: 5, description: "custom description" },
  ])("rejects invalid create input %j", async (body) => {
    await expectProblem(await createOrder(body), 400, "request.validation_failed");
    expect(mocks.startTopup).not.toHaveBeenCalled();
  });

  test("rejects non-JSON and malformed JSON bodies", async () => {
    await expectProblem(
      await createOrder({ creditUsd: 5 }, { ...apiKey, "Content-Type": "text/plain" }),
      415,
      "request.unsupported_media_type"
    );
    const malformed = await app.request(ordersPath, {
      method: "POST",
      headers: { ...apiKey, "Content-Type": "application/json" },
      body: "{",
    });
    await expectProblem(malformed, 400, "request.malformed_json");
    expect(mocks.startTopup).not.toHaveBeenCalled();
  });

  test("rejects owner overrides and invalid order numbers before querying", async () => {
    await expectProblem(
      await app.request(`${ordersPath}?userId=9`, { headers: apiKey }),
      400,
      "request.validation_failed"
    );
    for (const path of [
      `${syncPath}?userId=9`,
      `${ordersPath}/${orderNo.toUpperCase()}/sync`,
      `${ordersPath}/bad/sync`,
    ]) {
      await expectProblem(
        await app.request(path, { method: "POST", headers: apiKey }),
        400,
        "request.validation_failed"
      );
    }
    await expectProblem(
      await app.request(syncPath, {
        method: "POST",
        headers: { ...apiKey, "Content-Type": "application/json" },
        body: '{"userId":9}',
      }),
      400,
      "request.validation_failed"
    );
    expect(mocks.listTopups).not.toHaveBeenCalled();
    expect(mocks.syncTopup).not.toHaveBeenCalled();
  });

  test.each([
    ["disabled", 503],
    ["busy", 409],
    ["missing", 404],
    ["gateway", 503],
    ["mismatch", 409],
  ] as const)("maps %s to a stable public problem", async (code, status) => {
    mocks.syncTopup.mockRejectedValue(new TopupError(code));

    const response = await app.request(syncPath, { method: "POST", headers: apiKey });
    await expectProblem(response, status, `topup.${code}`);
    expect(mocks.syncTopup).toHaveBeenCalledExactlyOnceWith(userId, orderNo);
  });

  test("keeps unexpected repository error details private", async () => {
    mocks.listTopups.mockRejectedValue(new Error("private repository details"));
    const response = await app.request(ordersPath, { headers: apiKey });

    expect(await response.clone().text()).not.toContain("private repository details");
    await expectProblem(response, 500, "internal.error");
  });
});

const merchantId = "1234";
const secret = "fixture-merchant-secret";
const notification = {
  code: "0",
  mch_id: merchantId,
  order_no: "provider-order-1",
  out_trade_no: orderNo,
  pay_no: "payment-1",
  timestamp: "1796173200",
  total_fee: "35.50",
};

function signedForm() {
  const fields = Object.entries(notification)
    .sort()
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const sign = createHash("md5").update(`${fields}&key=${secret}`).digest("hex").toUpperCase();
  return new URLSearchParams({ ...notification, sign });
}

function notifyRequest(body: BodyInit | null, headers?: HeadersInit) {
  return new Request("https://hub.example/api/payments/ltzf/notify", {
    method: "POST",
    headers: headers ?? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body,
  });
}

async function expectNotifyFailure(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toMatch(/^text\/plain\b/);
  expect(await response.text()).toBe("FAIL");
}

describe("LTZF notification route", () => {
  beforeEach(() => {
    mocks.getLtzfMerchantForOrder.mockResolvedValue({ merchantId, secret });
    mocks.settleTopup.mockResolvedValue(undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  test("acknowledges only after settlement of a verified form notification", async () => {
    const settlement = Promise.withResolvers<void>();
    mocks.settleTopup.mockReturnValue(settlement.promise);
    const acknowledged = vi.fn();
    const body = signedForm().toString().replace("35.50", "35%2E50");
    const reply = notify(notifyRequest(body));
    void reply.then(acknowledged);

    try {
      await vi.waitFor(() =>
        expect(mocks.settleTopup).toHaveBeenCalledExactlyOnceWith({
          merchantId,
          orderNo,
          providerOrderNo: notification.order_no,
          payNo: notification.pay_no,
          amountFen: 3550,
        })
      );
      expect(acknowledged).not.toHaveBeenCalled();
    } finally {
      settlement.resolve();
    }

    const response = await reply;
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/plain\b/);
    expect(await response.text()).toBe("SUCCESS");
  });

  test("rejects tampering with a signed amount", async () => {
    const body = signedForm();
    body.set("total_fee", "1.00");
    await expectNotifyFailure(await notify(notifyRequest(body)), 400);
    expect(mocks.settleTopup).not.toHaveBeenCalled();
  });

  test.each(["&total_fee=35.50", "&%74otal_fee=35.50", "&extra=%ZZ", "&invalid-field"])(
    "rejects malformed or duplicate form fields %s",
    async (suffix) => {
      await expectNotifyFailure(await notify(notifyRequest(signedForm().toString() + suffix)), 400);
      expect(mocks.settleTopup).not.toHaveBeenCalled();
    }
  );

  test("rejects callback bodies that are absent or use an unsupported content type", async () => {
    await expectNotifyFailure(await notify(notifyRequest(null)), 400);
    await expectNotifyFailure(
      await notify(notifyRequest("{}", { "Content-Type": "application/json" })),
      415
    );
    expect(mocks.settleTopup).not.toHaveBeenCalled();
  });

  test("enforces the body limit with or without a content length header", async () => {
    const declaredTooLarge = notifyRequest(signedForm(), {
      "Content-Type": "application/x-www-form-urlencoded",
      "Content-Length": "8193",
    });
    await expectNotifyFailure(await notify(declaredTooLarge), 413);
    const oversized = notifyRequest(`${signedForm()}&extra=${"x".repeat(8192)}`);
    expect(oversized.headers.has("Content-Length")).toBe(false);
    await expectNotifyFailure(await notify(oversized), 413);
    expect(mocks.settleTopup).not.toHaveBeenCalled();
  });

  test("rejects a notification when merchant configuration is unavailable", async () => {
    mocks.getLtzfMerchantForOrder.mockResolvedValue(null);
    await expectNotifyFailure(await notify(notifyRequest(signedForm())), 503);
    expect(mocks.settleTopup).not.toHaveBeenCalled();
  });

  test("returns FAIL when settlement rejects", async () => {
    mocks.settleTopup.mockRejectedValue(new TopupError("mismatch"));
    await expectNotifyFailure(await notify(notifyRequest(signedForm())), 500);
    expect(mocks.settleTopup).toHaveBeenCalledOnce();
  });
});
