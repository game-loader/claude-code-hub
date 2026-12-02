import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createNativePayment,
  getLtzfCheckout,
  getLtzfMerchant,
  queryNativePayment,
  type VerifiedPayment,
  verifyNotification,
} from "@/lib/payments/ltzf";

const merchant = { merchantId: "1230000109", secret: "fixture-signing-key" };
const notifyPath = "/api/payments/ltzf/notify";
const notifyUrl = `https://pay.example.com${notifyPath}`;
const checkout = { ...merchant, notifyUrl, fenPerUsd: 703 };
const orderNo = "0123456789abcdef0123456789abcdef";
const providerOrderNo = "WX202211221155084844072633";
const payNo = "4200001635202211222291508463";
const qrUrl = "https://api.ltzf.cn/uploads/QRcode/wxpay/1667888007846.png";
const payment: VerifiedPayment = {
  merchantId: merchant.merchantId,
  orderNo,
  providerOrderNo,
  payNo,
  amountFen: 703,
};
const createInput = { orderNo, amountFen: 703, description: "Account credit 中文 + & test" };
const queryData = {
  mch_id: merchant.merchantId,
  out_trade_no: orderNo,
  order_no: providerOrderNo,
  pay_no: payNo,
  total_fee: "7.03",
  pay_status: 1,
};

// Fixture digests were generated with Python hashlib over the documented signing strings.
// This form deliberately orders fields differently and percent-encodes part of a signed value.
const notification =
  `total_fee=7%2E03&pay_no=${payNo}&sign=DA096AF19E2D3C1FC2E0945F8A29ADC1` +
  `&timestamp=1669518774&out_trade_no=${orderNo}&order_no=${providerOrderNo}` +
  `&code=0&mch_id=${merchant.merchantId}&attach=unsigned+metadata&trade_type=NATIVE`;

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("LTZF_MCH_ID", merchant.merchantId);
  vi.stubEnv("LTZF_KEY", merchant.secret);
  vi.stubEnv("LTZF_NOTIFY_URL", notifyUrl);
  vi.stubEnv("LTZF_CNY_PER_USD", "7.03");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("LTZF configuration", () => {
  it("reads merchant credentials separately from checkout settings", () => {
    expect(getLtzfMerchant()).toEqual(merchant);
    expect(getLtzfCheckout()).toEqual(checkout);
    vi.stubEnv("LTZF_NOTIFY_URL", undefined);
    vi.stubEnv("LTZF_CNY_PER_USD", undefined);
    expect(getLtzfCheckout()).toBeNull();
    expect(verifyNotification(getLtzfMerchant()!, new URLSearchParams(notification))).toEqual(
      payment
    );
  });

  it.each(["LTZF_MCH_ID", "LTZF_KEY"])("disables all operations when %s is missing", (key) => {
    vi.stubEnv(key, "  ");
    expect(getLtzfMerchant()).toBeNull();
    expect(getLtzfCheckout()).toBeNull();
  });

  it.each([
    [`http://pay.example.com${notifyPath}`],
    [`https://localhost${notifyPath}`],
    [`https://foo.localhost${notifyPath}`],
    [`https://192.168.0.3${notifyPath}`],
    [`https://[::1]${notifyPath}`],
    [`https://pay.internal${notifyPath}`],
    [`https://user:pass@pay.example.com${notifyPath}`],
    [`https://@pay.example.com${notifyPath}`],
    [`${notifyUrl}?`],
    [`${notifyUrl}#`],
    [`${notifyUrl}/`],
    [`https://pay.example.com/extra/..${notifyPath}`],
    [`https://pay.example.com:99999${notifyPath}`],
  ])("rejects callback URL %s", (url) => {
    vi.stubEnv("LTZF_NOTIFY_URL", url);
    expect(getLtzfCheckout()).toBeNull();
    expect(getLtzfMerchant()).toEqual(merchant);
  });

  it.each([
    ["0.01", 1],
    ["7.1", 710],
    ["7", 700],
    ["999.99", 99_999],
  ])("converts %s CNY per USD exactly to fen", (rate, fenPerUsd) => {
    vi.stubEnv("LTZF_CNY_PER_USD", rate);
    expect(getLtzfCheckout()).toEqual({ ...checkout, fenPerUsd });
  });

  it.each(["0", "1000", "7.001", "1e1", "+7", "-7", "NaN"])("rejects rate %s", (rate) => {
    vi.stubEnv("LTZF_CNY_PER_USD", rate);
    expect(getLtzfCheckout()).toBeNull();
    expect(getLtzfMerchant()).toEqual(merchant);
  });
});

describe("createNativePayment", () => {
  it("signs the required decoded fields and returns only the HTTPS QR image URL", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1669533132999);
    fetchMock.mockResolvedValue(
      Response.json({ code: 0, data: { code_url: "weixin://wxpay/bizpayurl", QRcode_url: qrUrl } })
    );

    await expect(createNativePayment(checkout, createInput)).resolves.toBe(qrUrl);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.ltzf.cn/api/wxpay/native");
    expect(options).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      redirect: "error",
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
    expect(Object.fromEntries(options?.body as URLSearchParams)).toEqual({
      mch_id: merchant.merchantId,
      out_trade_no: orderNo,
      total_fee: "7.03",
      body: createInput.description,
      timestamp: "1669533132",
      notify_url: notifyUrl,
      time_expire: "10m",
      sign: "1A698577E4C92657DC02608EAD92F030",
    });
    expect(new Headers(options?.headers).has("Authorization")).toBe(false);
  });

  it.each([
    { amountFen: 0 },
    { amountFen: 1.5 },
    { amountFen: Number.MAX_SAFE_INTEGER + 1 },
    { orderNo: "invalid" },
    { description: " " },
  ])("rejects invalid input %o before I/O", async (overrides) => {
    await expect(createNativePayment(checkout, { ...createInput, ...overrides })).rejects.toThrow(
      /^LTZF_INVALID_REQUEST$/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an untrusted callback supplied in a checkout object", async () => {
    await expect(
      createNativePayment({ ...checkout, notifyUrl: `${notifyUrl}?bad=1` }, createInput)
    ).rejects.toThrow(/^LTZF_INVALID_REQUEST$/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    "weixin://wxpay/bizpayurl?pr=token",
    "http://api.ltzf.cn/qr.png",
    "https://api.ltzf.cn.example.com/qr.png",
    "https://api.ltzf.cn@private.example.com/qr.png",
    "https://user@api.ltzf.cn/qr.png",
    "https://api.ltzf.cn:8000/qr.png",
    "https://api.ltzf.cn/relative/../",
  ])("rejects an invalid hosted QR value %s", async (QRcode_url) => {
    fetchMock.mockResolvedValue(Response.json({ code: 0, data: { QRcode_url } }));
    await expect(createNativePayment(checkout, createInput)).rejects.toThrow(
      /^LTZF_INVALID_RESPONSE$/
    );
  });

  it("rejects duplicate JSON keys even when the spelling is escaped", async () => {
    fetchMock.mockResolvedValue(
      new Response(`{"code":0,"data":{"QRcode_url":"${qrUrl}","QRcode_\\u0075rl":"${qrUrl}"}}`)
    );
    await expect(createNativePayment(checkout, createInput)).rejects.toThrow(
      /^LTZF_REQUEST_FAILED$/
    );
  });
});

describe("queryNativePayment", () => {
  it("signs the query and returns the matched paid order", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1669533132000);
    fetchMock.mockResolvedValue(Response.json({ code: 0, data: queryData }));
    await expect(queryNativePayment(merchant, orderNo)).resolves.toEqual(payment);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.ltzf.cn/api/wxpay/get_pay_order");
    expect(Object.fromEntries(options?.body as URLSearchParams)).toEqual({
      mch_id: merchant.merchantId,
      out_trade_no: orderNo,
      timestamp: "1669533132",
      sign: "E3FB23EA1682D5659C9DE2FF2C0CD6FC",
    });
  });

  it("returns null for a matching unpaid order without a payment number", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ code: 0, data: { ...queryData, pay_status: 0, pay_no: undefined } })
    );
    await expect(queryNativePayment(merchant, orderNo)).resolves.toBeNull();
  });

  it.each([
    { mch_id: "different", pay_status: 0 },
    { out_trade_no: "fedcba9876543210fedcba9876543210" },
    { order_no: "" },
    { pay_no: undefined },
    { pay_no: "https://private.example.com/path" },
    { pay_status: 2 },
    { pay_status: "1" },
    { total_fee: 7.03 },
    { total_fee: "90071992547409.92" },
  ])("throws for invalid or mismatched query data %o", async (overrides) => {
    fetchMock.mockResolvedValue(Response.json({ code: 0, data: { ...queryData, ...overrides } }));
    await expect(queryNativePayment(merchant, orderNo)).rejects.toThrow(/^LTZF_INVALID_RESPONSE$/);
  });

  it.each([
    null,
    [],
    { code: "0", data: queryData },
    { code: 1, msg: merchant.secret },
    { code: 0 },
  ])("throws a fixed error for invalid query envelope %o", async (envelope) => {
    fetchMock.mockResolvedValue(Response.json(envelope));
    await expect(queryNativePayment(merchant, orderNo)).rejects.toThrow(/^LTZF_INVALID_RESPONSE$/);
  });

  it("rejects an invalid merchant order number before I/O", async () => {
    await expect(queryNativePayment(merchant, "wrong-order")).rejects.toThrow(
      /^LTZF_INVALID_REQUEST$/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sanitizes network, HTTP, redirect, and malformed JSON failures", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error(`upstream error, key=${merchant.secret}`))
      .mockResolvedValueOnce(new Response(merchant.secret, { status: 502 }))
      .mockResolvedValueOnce(Response.redirect("https://private.example.com/"))
      .mockResolvedValueOnce(new Response(merchant.secret));

    for (let i = 0; i < 4; i++) {
      await expect(queryNativePayment(merchant, orderNo)).rejects.toThrow(/^LTZF_REQUEST_FAILED$/);
    }
  });

  it("propagates the timeout signal to fetch and sanitizes the abort", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    fetchMock.mockImplementationOnce(
      (_, options) =>
        new Promise((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error(merchant.secret)));
        })
    );

    const request = queryNativePayment(merchant, orderNo);
    expect(timeout).toHaveBeenCalledWith(10_000);
    controller.abort();
    await expect(request).rejects.toThrow(/^LTZF_REQUEST_FAILED$/);
  });
});

describe("verifyNotification", () => {
  it("verifies an independent fixture with decoded values and ignores unsigned metadata", () => {
    const params = new URLSearchParams(notification);
    params.set("attach", "changed unsigned metadata");
    expect(verifyNotification(merchant, params)).toEqual(payment);
  });

  it.each(["out_trade_no", "sign", "attach"])("rejects duplicate %s fields", (field) => {
    const params = new URLSearchParams(notification);
    params.append(field, params.get(field) ?? "");
    expect(verifyNotification(merchant, params)).toBeNull();
  });

  it.each([
    ["total_fee", "7.04"],
    ["mch_id", "another"],
    ["out_trade_no", "not-hex"],
    ["order_no", "https://private.example.com/path"],
    ["timestamp", "1e9"],
    ["pay_no", ""],
    ["sign", ""],
    ["sign", "bad-hex"],
    ["sign", "da096af19e2d3c1fc2e0945f8a29adc1"],
  ])("rejects tampering with %s set to %s", (field, value) => {
    const params = new URLSearchParams(notification);
    params.set(field, value);
    expect(verifyNotification(merchant, params)).toBeNull();
  });

  it("rejects signed failure notifications and signatures for a different secret", () => {
    const params = new URLSearchParams(notification);
    expect(verifyNotification({ ...merchant, secret: "different" }, params)).toBeNull();
    params.set("code", "1");
    params.set("sign", "E8AE071351D70EE8CA5E2D94436B14BF");
    expect(verifyNotification(merchant, params)).toBeNull();
  });

  it.each([
    ["7.30", "CD7779635D3D936EEAA860860DD4F68F", 730],
    ["7.031", "03394C16C538CBDF0CCFB4B4477BD7B4", null],
    ["90071992547409.91", "D0BC2320463134D5346D619FB348EF34", Number.MAX_SAFE_INTEGER],
    ["90071992547409.92", "F7EDC3F4F82FCF29D5F408E9942CEDE6", null],
  ])("converts signed amount %s only if it fits in exact whole fen", (fee, sign, amountFen) => {
    const params = new URLSearchParams(notification);
    params.set("total_fee", fee);
    params.set("sign", sign);
    expect(verifyNotification(merchant, params)).toEqual(
      amountFen ? { ...payment, amountFen } : null
    );
  });
});
