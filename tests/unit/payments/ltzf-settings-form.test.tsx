/** @vitest-environment happy-dom */

import type { Window } from "happy-dom";
import { NextIntlClientProvider } from "next-intl";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LtzfSettingsForm } from "@/app/[locale]/settings/config/_components/ltzf-settings-form";
import { ApiError } from "@/lib/api-client/v1/errors";
import type { LtzfSettingsView } from "@/lib/payments/ltzf-settings-types";
import config from "../../../messages/en/settings/config.json";

const mock = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api-client/v1/client", () => ({ apiClient: mock }));

const t = config.ltzf;
const endpoint = "/api/v1/system/settings/ltzf";
const callbackPath = "/api/payments/ltzf/notify";
const view: LtzfSettingsView = {
  source: "environment",
  enabled: true,
  merchantId: "shop_1",
  notifyUrl: `https://pay.example.com${callbackPath}`,
  cnyPerUsd: "7.20",
  hasSecret: true,
};

describe("LTZF payment settings", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const browser = (window as unknown as Window).happyDOM;
  const originalUrl = window.location.href;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mock.get.mockResolvedValue(view);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    browser.setURL(originalUrl);
  });

  async function render() {
    await act(async () => {
      root.render(
        <NextIntlClientProvider locale="en" messages={{ settings: { config } }} timeZone="UTC">
          <LtzfSettingsForm />
        </NextIntlClientProvider>
      );
    });
  }

  function button(label: string): HTMLButtonElement {
    const match = Array.from(container.querySelectorAll("button")).find(
      (item) => item.textContent === label
    );
    if (!match) throw new Error(`Missing button: ${label}`);
    return match;
  }

  function input(label: string): HTMLInputElement {
    const match = Array.from(container.querySelectorAll("label")).find(
      (item) => item.textContent === label
    )?.control;
    if (!(match instanceof HTMLInputElement)) throw new Error(`Missing input: ${label}`);
    return match;
  }

  function edit(label: string, value: string) {
    const element = input(label);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        element,
        value
      );
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function click(label: string) {
    await act(async () => button(label).click());
  }

  function alert() {
    return container.querySelector('[role="alert"]');
  }

  it("shows loading, offers recovery after a GET failure, and loads without filling the password", async () => {
    const initial = Promise.withResolvers<LtzfSettingsView>();
    mock.get.mockReturnValueOnce(initial.promise);
    await render();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t.loading);
    expect(container.querySelector("form")).toBeNull();
    await act(async () => initial.reject(new Error("private error detail")));

    expect(alert()?.textContent).toBe(t.errors.loadFailed);
    expect(container.querySelector("form")).toBeNull();
    await click(t.retry);
    expect(mock.get).toHaveBeenCalledTimes(2);
    expect(mock.get).toHaveBeenLastCalledWith(
      endpoint,
      expect.objectContaining({ cache: "no-store", signal: expect.any(AbortSignal) })
    );
    expect(alert()).toBeNull();
    expect(input(t.merchantId).value).toBe(view.merchantId);
    expect(input(t.notifyUrl).value).toBe(view.notifyUrl);
    expect(input(t.secret).type).toBe("password");
    expect(input(t.secret).value).toBe("");
    expect(container.textContent).toContain(t.keepSecret);
    expect(container.textContent).toContain(t.source.environment);
  });

  it("saves a pause and a price edit without replacing the merchant secret", async () => {
    const request = Promise.withResolvers<LtzfSettingsView>();
    mock.put.mockReturnValueOnce(request.promise);
    await render();
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle?.labels?.[0]?.textContent).toBe(t.enabled);
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain(t.enabledHint);

    act(() => toggle?.click());
    edit(t.cnyPerUsd, "8,75");
    await click(t.save);
    expect(mock.put).toHaveBeenCalledExactlyOnceWith(endpoint, {
      enabled: false,
      merchantId: view.merchantId,
      notifyUrl: view.notifyUrl,
      cnyPerUsd: "8.75",
    });
    expect(button(t.saving).disabled).toBe(true);
    expect(container.querySelector("fieldset")?.disabled).toBe(true);
    await act(async () =>
      request.resolve({ ...view, source: "database", enabled: false, cnyPerUsd: "8.75" })
    );
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t.saved);
    expect(container.textContent).toContain(t.source.database);
    expect(input(t.cnyPerUsd).value).toBe("8.75");
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
  });

  it("prefills the public HTTPS callback and clears a typed replacement only after a successful save", async () => {
    browser.setURL("https://hub.example.com/en/settings/config");
    mock.get.mockResolvedValue({ ...view, notifyUrl: "", hasSecret: false });
    mock.put.mockRejectedValueOnce(new Error("private error detail"));
    const notifyUrl = `https://alternate.example.com${callbackPath}`;
    mock.put.mockResolvedValueOnce({ ...view, notifyUrl, source: "database" });
    await render();

    expect(input(t.notifyUrl).value).toBe(`https://hub.example.com${callbackPath}`);
    expect(input(t.secret).getAttribute("aria-required")).toBe("true");
    expect(container.textContent).toContain(t.newSecret);
    expect(container.textContent).toContain(t.notifyUrlHint.replace("{path}", callbackPath));
    await click(t.save);
    expect(alert()?.textContent).toBe(t.errors.secret_required);
    expect(mock.put).not.toHaveBeenCalled();

    edit(t.notifyUrl, notifyUrl);
    edit(t.secret, "test-replacement");
    await click(t.save);
    expect(alert()?.textContent).toBe(t.errors.saveFailed);
    expect(input(t.secret).value).toBe("test-replacement");
    await click(t.save);
    expect(mock.put).toHaveBeenLastCalledWith(endpoint, {
      enabled: true,
      merchantId: view.merchantId,
      notifyUrl,
      cnyPerUsd: view.cnyPerUsd,
      secret: "test-replacement",
    });
    expect(alert()).toBeNull();
    expect(input(t.secret).value).toBe("");
    expect(container.textContent).toContain(t.keepSecret);
  });

  it("leaves the callback empty on a local origin and can save a disabled configuration", async () => {
    browser.setURL("https://local.internal/en/settings/config");
    const disabled = {
      ...view,
      enabled: false,
      merchantId: "",
      notifyUrl: "",
      cnyPerUsd: "",
      hasSecret: false,
    };
    mock.get.mockResolvedValue(disabled);
    mock.put.mockResolvedValue({ ...disabled, source: "database" });
    await render();
    expect(input(t.notifyUrl).value).toBe("");
    await click(t.save);
    expect(mock.put).toHaveBeenCalledExactlyOnceWith(endpoint, {
      enabled: false,
      merchantId: "",
      notifyUrl: "",
      cnyPerUsd: "",
    });
  });

  it("blocks invalid fields and associates the localized error with its input", async () => {
    await render();
    const cases = [
      [t.merchantId, view.merchantId, ["shop 1"], t.errors.invalid_merchant],
      [
        t.notifyUrl,
        view.notifyUrl,
        [
          `http://pay.example.com${callbackPath}`,
          `https://localhost${callbackPath}`,
          `https://pay.local${callbackPath}`,
          `https://pay.example.com:99999${callbackPath}`,
          `https://pay.example.com${callbackPath}?query=1`,
          `https://user@pay.example.com${callbackPath}`,
        ],
        t.errors.invalid_callback,
      ],
      [
        t.cnyPerUsd,
        view.cnyPerUsd,
        ["", "0", "-1", "7.123", "1000", "1e1"],
        t.errors.invalid_price,
      ],
      [t.secret, "", ["  "], t.errors.invalid_secret],
    ] as const;

    for (const [label, valid, invalidValues, error] of cases) {
      for (const invalid of invalidValues) {
        edit(label, invalid);
        await click(t.save);
        expect(alert()?.textContent).toBe(error);
        expect(alert()?.id).toBeTruthy();
        expect(input(label).getAttribute("aria-describedby")?.split(" ")).toContain(alert()?.id);
        expect(input(label).getAttribute("aria-invalid")).toBe("true");
      }
      edit(label, valid);
      expect(alert()).toBeNull();
    }
    expect(mock.put).not.toHaveBeenCalled();
    edit(t.cnyPerUsd, "999.99");
    mock.put.mockResolvedValue({ ...view, cnyPerUsd: "999.99" });
    await click(t.save);
    expect(mock.put).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({ cnyPerUsd: "999.99" })
    );
  });

  it.each([
    ["invalid_merchant", t.merchantId, t.errors.invalid_merchant],
    ["invalid_callback", t.notifyUrl, t.errors.invalid_callback],
    ["invalid_price", t.cnyPerUsd, t.errors.invalid_price],
    ["secret_required", t.secret, t.errors.secret_required],
    ["invalid_secret", t.secret, t.errors.invalid_secret],
    ["storage_key_unavailable", null, t.errors.storage_key_unavailable],
    ["unknown", null, t.errors.saveFailed],
    ["auth.forbidden", null, t.errors.saveFailed],
  ])("maps %s to localized feedback", async (code, label, message) => {
    mock.put.mockRejectedValue(
      new ApiError({
        status: 400,
        errorCode: code.includes(".") ? code : `ltzf_settings.${code}`,
        detail: "private error detail",
      })
    );
    await render();
    await click(t.save);
    expect(alert()?.textContent).toBe(message);
    if (label) expect(input(label).getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).not.toContain("private error detail");
  });
});
