import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";

type LtzfMerchant = { merchantId: string; secret: string };
type LtzfCheckout = LtzfMerchant & { notifyUrl: string; fenPerUsd: number };

export type VerifiedPayment = {
  merchantId: string;
  orderNo: string;
  providerOrderNo: string;
  payNo: string;
  amountFen: number;
};

const API_ORIGIN = "https://api.ltzf.cn";
const NOTIFY_PATH = "/api/payments/ltzf/notify";
const ORDER_NO = /^[a-fA-F0-9]{32}$/;
const IDENTIFIER = /^[a-zA-Z0-9_-]+$/;
const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
const LOCAL_SUFFIX =
  /(?:\.(?:localhost|local|localdomain|internal|lan|test|invalid|example|onion)|\.home\.arpa)$/;
const NOTIFICATION_SIGNED_FIELDS = [
  "code",
  "mch_id",
  "order_no",
  "out_trade_no",
  "pay_no",
  "timestamp",
  "total_fee",
] as const;

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function isOrderNo(value: unknown): value is string {
  return typeof value === "string" && ORDER_NO.test(value);
}

function parseFen(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parts = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!parts) return null;
  const fen = Number(parts[1] + (parts[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(fen) && fen > 0 ? fen : null;
}

function parseHttpsUrl(value: string): URL | null {
  // Require a literal authority and path. URL parsing alone normalizes backslashes and whitespace.
  if (!/^https:\/\/[^/@?#]+\//i.test(value) || /[\s\\#]/.test(value)) return null;
  return URL.parse(value);
}

function parseNotifyUrl(value: string): string | null {
  const url = parseHttpsUrl(value);
  if (
    !url ||
    value.slice(value.indexOf("/", "https://".length)) !== NOTIFY_PATH ||
    !DNS_NAME.test(url.hostname) ||
    LOCAL_SUFFIX.test(url.hostname)
  ) {
    return null;
  }
  return url.href;
}

export function getLtzfMerchant(): LtzfMerchant | null {
  const merchantId = process.env.LTZF_MCH_ID?.trim();
  const secret = process.env.LTZF_KEY?.trim();
  return isIdentifier(merchantId) && secret ? { merchantId, secret } : null;
}

export function getLtzfCheckout(): LtzfCheckout | null {
  const merchant = getLtzfMerchant();
  const notifyUrl = parseNotifyUrl(process.env.LTZF_NOTIFY_URL?.trim() ?? "");
  const fenPerUsd = parseFen(process.env.LTZF_CNY_PER_USD?.trim());
  if (!merchant || !notifyUrl || fenPerUsd === null || fenPerUsd > 99_999) return null;
  return { ...merchant, notifyUrl, fenPerUsd };
}

function sign(fields: Readonly<Record<string, string>>, secret: string): string {
  // LTZF signs decoded values and only the required fields for each operation.
  const pairs = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key]}`);
  return createHash("md5")
    .update(`${pairs.join("&")}&key=${secret}`)
    .digest("hex")
    .toUpperCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseResponseJson(raw: string): unknown {
  const payload: unknown = JSON.parse(raw);
  // JSON.parse accepts duplicate keys. Scan the valid JSON for keys before trusting its values.
  const objects: Set<string>[] = [];
  for (const [token, quoted, colon] of raw.matchAll(/("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}]/g)) {
    if (token === "{") {
      objects.push(new Set());
    } else if (token === "}") {
      objects.pop();
    } else if (colon) {
      const key: string = JSON.parse(quoted);
      const keys = objects[objects.length - 1];
      if (keys.has(key)) throw new Error("LTZF_INVALID_RESPONSE");
      keys.add(key);
    }
  }
  return payload;
}

async function post(
  endpoint: "/api/wxpay/native" | "/api/wxpay/get_pay_order",
  required: Record<string, string>,
  secret: string,
  optional?: { time_expire: string }
): Promise<Record<string, unknown>> {
  let payload: unknown;
  try {
    const response = await fetch(`${API_ORIGIN}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...required, ...optional, sign: sign(required, secret) }),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error();
    payload = parseResponseJson(await response.text());
  } catch {
    // Network errors and upstream bodies can include data that must stay out of caller errors.
    throw new Error("LTZF_REQUEST_FAILED");
  }
  if (!isRecord(payload) || payload.code !== 0 || !isRecord(payload.data)) {
    throw new Error("LTZF_INVALID_RESPONSE");
  }
  return payload.data;
}

export async function createNativePayment(
  config: LtzfCheckout,
  { orderNo, amountFen, description }: { orderNo: string; amountFen: number; description: string }
): Promise<string> {
  const notifyUrl = parseNotifyUrl(config.notifyUrl);
  if (
    !notifyUrl ||
    !isIdentifier(config.merchantId) ||
    !config.secret ||
    !isOrderNo(orderNo) ||
    !Number.isSafeInteger(amountFen) ||
    amountFen <= 0 ||
    !description.trim()
  ) {
    throw new Error("LTZF_INVALID_REQUEST");
  }
  const digits = String(amountFen).padStart(3, "0");
  const data = await post(
    "/api/wxpay/native",
    {
      mch_id: config.merchantId,
      out_trade_no: orderNo,
      total_fee: `${digits.slice(0, -2)}.${digits.slice(-2)}`,
      body: description,
      timestamp: String(Math.floor(Date.now() / 1000)),
      notify_url: notifyUrl,
    },
    config.secret,
    { time_expire: "10m" }
  );
  const qrUrl = typeof data.QRcode_url === "string" ? parseHttpsUrl(data.QRcode_url) : null;
  if (!qrUrl || qrUrl.origin !== API_ORIGIN || qrUrl.pathname === "/") {
    throw new Error("LTZF_INVALID_RESPONSE");
  }
  return qrUrl.href;
}

function readVerifiedPayment(
  merchantId: string,
  orderNo: string,
  providerOrderNo: string,
  amountFen: number,
  payNo: unknown
): VerifiedPayment | null {
  return isIdentifier(payNo) ? { merchantId, orderNo, providerOrderNo, payNo, amountFen } : null;
}

export async function queryNativePayment(
  merchant: LtzfMerchant,
  orderNo: string
): Promise<VerifiedPayment | null> {
  if (!isIdentifier(merchant.merchantId) || !merchant.secret || !isOrderNo(orderNo)) {
    throw new Error("LTZF_INVALID_REQUEST");
  }
  const data = await post(
    "/api/wxpay/get_pay_order",
    {
      mch_id: merchant.merchantId,
      out_trade_no: orderNo,
      timestamp: String(Math.floor(Date.now() / 1000)),
    },
    merchant.secret
  );
  const amountFen = parseFen(data.total_fee);
  if (
    data.mch_id !== merchant.merchantId ||
    data.out_trade_no !== orderNo ||
    !isIdentifier(data.order_no) ||
    amountFen === null
  ) {
    throw new Error("LTZF_INVALID_RESPONSE");
  }
  if (data.pay_status === 0) return null;
  const payment = readVerifiedPayment(
    merchant.merchantId,
    orderNo,
    data.order_no,
    amountFen,
    data.pay_no
  );
  if (data.pay_status !== 1 || !payment) throw new Error("LTZF_INVALID_RESPONSE");
  return payment;
}

export function verifyNotification(
  merchant: LtzfMerchant,
  params: URLSearchParams
): VerifiedPayment | null {
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (seen.has(key)) return null;
    seen.add(key);
  }

  const signature = params.get("sign");
  if (!merchant.secret || !signature || !/^[0-9A-F]{32}$/.test(signature)) return null;
  const fields: Record<string, string> = {};
  for (const key of NOTIFICATION_SIGNED_FIELDS) {
    const value = params.get(key);
    if (!value) return null;
    fields[key] = value;
  }

  const amountFen = parseFen(fields.total_fee);
  if (
    fields.code !== "0" ||
    fields.mch_id !== merchant.merchantId ||
    !isIdentifier(fields.mch_id) ||
    !isOrderNo(fields.out_trade_no) ||
    !isIdentifier(fields.order_no) ||
    !/^\d+$/.test(fields.timestamp) ||
    amountFen === null
  ) {
    return null;
  }
  const expected = sign(fields, merchant.secret);
  if (!timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))) return null;
  return readVerifiedPayment(
    fields.mch_id,
    fields.out_trade_no,
    fields.order_no,
    amountFen,
    fields.pay_no
  );
}
