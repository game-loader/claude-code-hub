export const LTZF_NOTIFY_PATH = "/api/payments/ltzf/notify";
const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
const LOCAL_SUFFIX =
  /(?:\.(?:localhost|local|localdomain|internal|lan|test|invalid|example|onion)|\.home\.arpa)$/;

export function parseLtzfFen(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parts = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!parts) return null;
  const fen = Number(parts[1] + (parts[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(fen) && fen > 0 ? fen : null;
}

export function parseLtzfHttpsUrl(value: string): URL | null {
  // Require a literal authority and path. URL parsing alone normalizes backslashes and whitespace.
  if (!/^https:\/\/[^/@?#]+\//i.test(value) || /[\s\\#]/.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function parseLtzfNotifyUrl(value: string): string | null {
  const url = parseLtzfHttpsUrl(value);
  if (
    !url ||
    value.length > 2048 ||
    value.slice(value.indexOf("/", "https://".length)) !== LTZF_NOTIFY_PATH ||
    !DNS_NAME.test(url.hostname) ||
    LOCAL_SUFFIX.test(url.hostname)
  ) {
    return null;
  }
  return url.href;
}

export function isLtzfMerchantId(value: string): boolean {
  return value.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(value);
}

export function parseLtzfPrice(value: string): number | null {
  const fen = parseLtzfFen(value);
  return fen !== null && fen <= 99_999 ? fen : null;
}
