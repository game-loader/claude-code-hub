import { verifyNotification } from "@/lib/payments/ltzf";
import { getLtzfMerchantForOrder } from "@/repository/ltzf-settings";

export const runtime = "nodejs";

const MAX_FORM_BYTES = 8 * 1024;

function fail(status: number): Response {
  return new Response("FAIL", { status });
}

function decodeFormValue(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, " "));
}

async function readNotification(request: Request): Promise<URLSearchParams | Response> {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/x-www-form-urlencoded") return fail(415);
  if (Number(request.headers.get("content-length")) > MAX_FORM_BYTES) return fail(413);
  if (!request.body) return fail(400);

  const reader = request.body.getReader();
  try {
    const bytes = new Uint8Array(MAX_FORM_BYTES);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_FORM_BYTES) {
        void reader.cancel().catch(() => {});
        return fail(413);
      }
      bytes.set(value, size);
      size += value.byteLength;
    }

    const form = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    const params = new URLSearchParams();
    for (const field of form.split("&")) {
      const separator = field.indexOf("=");
      if (separator < 1) return fail(400);
      const name = decodeFormValue(field.slice(0, separator));
      if (params.has(name)) return fail(400);
      params.append(name, decodeFormValue(field.slice(separator + 1)));
    }
    return params;
  } catch {
    return fail(400);
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    const params = await readNotification(request);
    if (params instanceof Response) return params;

    const merchant = await getLtzfMerchantForOrder(params.get("mch_id") ?? "");
    if (!merchant) return fail(503);
    const payment = verifyNotification(merchant, params);
    if (!payment) return fail(400);

    const { settleTopup } = await import("@/repository/quota-topups");
    await settleTopup(payment);
    return new Response("SUCCESS");
  } catch {
    return fail(500);
  }
}
