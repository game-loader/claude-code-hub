/** @vitest-environment happy-dom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DashboardQuotaPage from "@/app/[locale]/dashboard/my-quota/page";
import { TopupCard } from "@/app/[locale]/my-usage/_components/topup-card";
import MyUsagePage from "@/app/[locale]/my-usage/page";
import type { MyUsageQuota } from "@/lib/api-client/v1/actions/my-usage";
import { ApiError } from "@/lib/api-client/v1/errors";
import type { TopupOrder, TopupOverview } from "@/lib/payments/types";
import myUsage from "../../../messages/en/myUsage.json";

const mock = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  refresh: vi.fn(),
  getQuota: vi.fn(),
  getSession: vi.fn(),
  getServerQuota: vi.fn(),
}));

vi.mock("@/lib/api-client/v1/client", () => ({ apiClient: { get: mock.get, post: mock.post } }));
vi.mock("@/i18n/routing", () => ({ useRouter: () => ({ refresh: mock.refresh }) }));
vi.mock("@/lib/api-client/v1/actions/my-usage", () => ({ getMyQuota: mock.getQuota }));
vi.mock("@/lib/api-client/v1/actions/system-config", () => ({
  getServerTimeZone: async () => ({ ok: true, data: { timeZone: "UTC" } }),
}));
vi.mock("@/app/[locale]/my-usage/_components/collapsible-quota-card", () => ({
  CollapsibleQuotaCard: () => <div data-testid="legacy-quota" />,
}));
vi.mock("@/app/[locale]/my-usage/_components/quota-cards", () => ({
  QuotaCards: () => <div data-testid="legacy-quota" />,
}));
vi.mock("@/app/[locale]/my-usage/_components/expiration-info", () => ({
  ExpirationInfo: () => null,
}));
vi.mock("@/app/[locale]/my-usage/_components/my-usage-header", () => ({
  MyUsageHeader: () => null,
}));
vi.mock("@/app/[locale]/my-usage/_components/provider-group-info", () => ({
  ProviderGroupInfo: () => null,
}));
vi.mock("@/app/[locale]/my-usage/_components/statistics-summary-card", () => ({
  StatisticsSummaryCard: () => null,
}));
vi.mock("@/app/[locale]/my-usage/_components/usage-logs-section", () => ({
  UsageLogsSection: () => null,
}));
vi.mock("@/actions/my-usage", () => ({ getMyQuota: mock.getServerQuota }));
vi.mock("@/lib/auth", () => ({ getSession: mock.getSession }));
vi.mock("@/repository/system-config", () => ({
  getSystemSettings: async () => ({ currencyDisplay: "USD" }),
}));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));

const t = myUsage.topUp;
const path = "/api/v1/me/top-ups";
const pending: TopupOrder = {
  orderNo: "order-1",
  amountFen: 7_150,
  creditUsd: 10,
  status: "pending",
  qrUrl: "https://api.ltzf.cn/uploads/QRcode/wxpay/example.png",
  createdAt: "2026-12-02T02:00:00Z",
};
const paid: TopupOrder = { ...pending, status: "paid", qrUrl: null };
const expired: TopupOrder = { ...pending, status: "expired", qrUrl: null };
const load = (changes: Partial<TopupOverview> = {}): TopupOverview => ({
  fenPerUsd: 715,
  balanceUsd: null,
  orders: [],
  ...changes,
});
const quota = {
  keyCurrentConcurrentSessions: 1,
  keyLimitConcurrentSessions: 2,
  userCurrentConcurrentSessions: 3,
  userLimitConcurrentSessions: null,
} as MyUsageQuota;

describe("account top-ups", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    client = new QueryClient();
    mock.get.mockResolvedValue(load());
  });

  afterEach(() => {
    act(() => root.unmount());
    client.clear();
    container.remove();
    vi.useRealTimers();
  });

  async function tick(ms = 10) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  async function render(node: ReactNode) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <NextIntlClientProvider locale="en" messages={{ myUsage }} timeZone="UTC">
            {node}
          </NextIntlClientProvider>
        </QueryClientProvider>
      );
    });
    await tick();
  }

  function renderCard(initialQuota = quota) {
    return render(
      <TopupCard quota={initialQuota}>
        <div data-testid="legacy-quota" />
      </TopupCard>
    );
  }

  function button(label: string): HTMLButtonElement {
    const match = Array.from(container.querySelectorAll("button")).find(
      (item) => item.textContent === label
    );
    if (!match) throw new Error(`Missing button: ${label}`);
    return match;
  }

  async function click(label: string) {
    await act(async () => button(label).click());
    await tick();
  }

  function setAmount(value: string) {
    const input = container.querySelector("input");
    if (!input) throw new Error("Missing credit amount");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("quotes CNY for USD credit, explains the first payment, and displays the created order", async () => {
    mock.post.mockResolvedValue({ ...pending, creditUsd: 12, amountFen: 8_580 });
    await renderCard();

    expect(container.textContent).toContain(t.firstPayment);
    expect(container.textContent).toContain(t.creditLabel);
    expect(container.textContent).toMatch(/CNY\s+71\.50/);

    for (const value of ["", "1.5", "1e2", "0", "1001"]) {
      setAmount(value);
      expect(button(t.create).disabled).toBe(true);
      expect(container.textContent).toContain(t.noQuote);
    }
    expect(mock.post).not.toHaveBeenCalled();

    setAmount("12");
    expect(container.textContent).toMatch(/CNY\s+85\.80/);
    await click(t.create);
    expect(mock.post).toHaveBeenCalledExactlyOnceWith(path, { creditUsd: 12 });
    expect(container.querySelector("img")?.getAttribute("src")).toBe(pending.qrUrl);
    expect(container.textContent).toContain(t.pending);
    expect(container.textContent).toMatch(/USD\s+12\.00/);
    expect(document.activeElement?.textContent).toBe(t.orderHeading);

    act(() => container.querySelector("img")?.dispatchEvent(new Event("error")));
    expect(container.querySelector("a")?.getAttribute("href")).toBe(pending.qrUrl);
    expect(container.textContent).toContain(t.openQr);
  });

  it("recovers an older pending order, retries manual sync, and refreshes dashboard quota", async () => {
    const other: TopupOrder = { ...pending, qrUrl: null, orderNo: "another/order" };
    mock.get.mockResolvedValue(load({ orders: [pending, other] }));
    mock.getServerQuota.mockResolvedValue({ ok: true, data: quota });
    mock.getSession.mockResolvedValue({ user: { id: 4, role: "admin" } });
    await render(await DashboardQuotaPage({ params: Promise.resolve({ locale: "en" }) }));

    expect(container.querySelector("img")?.alt).toBe(t.qrLabel);
    await click(t.view);
    expect(container.textContent).toContain(t.qrUnavailable);
    expect(container.querySelector("img")).toBeNull();

    mock.post.mockRejectedValueOnce(new Error("provider unavailable"));
    await click(t.sync);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t.syncError);

    const confirmed = { ...other, status: "paid" as const };
    mock.post.mockResolvedValue(confirmed);
    mock.get.mockResolvedValue(load({ balanceUsd: "10", orders: [pending, confirmed] }));
    await click(t.sync);
    expect(mock.post).toHaveBeenLastCalledWith(`${path}/another%2Forder/sync`);
    expect(container.textContent).toContain(t.paid);
    expect(container.textContent).toMatch(/USD\s+10\.00/);
    expect(container.querySelector('[data-testid="legacy-quota"]')).toBeNull();
    expect(mock.refresh).toHaveBeenCalledTimes(1);
  });

  it("polls the local overview and refreshes read-only quota on confirmation", async () => {
    mock.getQuota.mockResolvedValue({ ok: true, data: quota });
    mock.get.mockResolvedValueOnce(load({ orders: [pending] }));
    mock.get.mockResolvedValue(load({ balanceUsd: "4.125", orders: [paid] }));
    await render(<MyUsagePage />);

    expect(mock.getQuota).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="legacy-quota"]')).not.toBeNull();
    expect(container.querySelector("img")).not.toBeNull();
    await tick(5_000);
    await tick();

    expect(mock.getQuota).toHaveBeenCalledTimes(2);
    expect(mock.post).not.toHaveBeenCalled();
    expect(container.textContent).toMatch(/USD\s+4\.125/);
    expect(container.textContent).toContain(t.paid);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-testid="legacy-quota"]')).toBeNull();
    expect(container.textContent).toContain(myUsage.quota.concurrent);

    const calls = mock.get.mock.calls.length;
    await tick(15_000);
    expect(mock.get).toHaveBeenCalledTimes(calls);
  });

  it("disables new payments but keeps the zero wallet and concurrent limits when unconfigured", async () => {
    mock.get.mockResolvedValue(load({ fenPerUsd: null, balanceUsd: "0", orders: [expired] }));
    await renderCard({ ...quota, prepaidBalanceUsd: "0" });

    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).toContain(t.unavailable);
    expect(container.textContent).toContain(t.expired);
    expect(container.textContent).toMatch(/USD\s+0\.00/);
    expect(container.textContent).toContain("1 / 2");
    expect(container.textContent).toContain(myUsage.quota.unlimited);
    expect(container.querySelector('[data-testid="legacy-quota"]')).toBeNull();
  });

  it("allows rechecking an expired order when payment confirmation was delayed", async () => {
    mock.get.mockResolvedValue(load({ orders: [expired] }));
    await renderCard();
    expect(container.textContent).toContain(t.expired);
    expect(container.querySelector("img")).toBeNull();

    mock.post.mockResolvedValue(paid);
    mock.get.mockResolvedValue(load({ balanceUsd: "10", orders: [paid] }));
    await click(t.sync);
    expect(mock.post).toHaveBeenCalledExactlyOnceWith(`${path}/${expired.orderNo}/sync`);
    expect(container.textContent).toContain(t.paid);
    expect(mock.refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps the initial wallet visible after a load error and recovers on reload", async () => {
    mock.get.mockRejectedValueOnce(new Error("offline"));
    mock.get.mockResolvedValue(load({ fenPerUsd: null, balanceUsd: "7" }));
    await renderCard({ ...quota, prepaidBalanceUsd: "8" });

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t.loadError);
    expect(container.textContent).toMatch(/USD\s+8\.00/);
    await click(t.reload);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toMatch(/USD\s+7\.00/);
  });

  it("requires reload after uncertain creation and restores the order without another POST", async () => {
    mock.post.mockRejectedValueOnce(new Error("connection lost"));
    await renderCard();
    await click(t.create);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t.createError);
    expect(button(t.create).disabled).toBe(true);

    mock.get.mockResolvedValue(load({ orders: [pending] }));
    await click(t.reload);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector("img")?.alt).toBe(t.qrLabel);
    expect(mock.post).toHaveBeenCalledTimes(1);
  });

  it("skips the recharge API for the synthetic admin dashboard session", async () => {
    mock.getSession.mockResolvedValue({ user: { id: -1, role: "admin" } });
    mock.getServerQuota.mockResolvedValue({ ok: true, data: quota });
    await render(await DashboardQuotaPage({ params: Promise.resolve({ locale: "en" }) }));

    expect(container.textContent).not.toContain(t.title);
    expect(container.querySelector('[data-testid="legacy-quota"]')).not.toBeNull();
    expect(mock.get).not.toHaveBeenCalled();
  });

  it("suppresses the card when the account endpoint denies access", async () => {
    mock.get.mockRejectedValue(
      new ApiError({ status: 403, errorCode: "topup.user_required", detail: "" })
    );
    await renderCard();

    expect(container.textContent).not.toContain(t.title);
    expect(container.querySelector('[data-testid="legacy-quota"]')).not.toBeNull();
  });
});
