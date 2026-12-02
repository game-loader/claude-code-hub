"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Image from "next/image";
import { useFormatter, useTranslations } from "next-intl";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useRouter } from "@/i18n/routing";
import type { MyUsageQuota } from "@/lib/api-client/v1/actions/my-usage";
import { apiClient } from "@/lib/api-client/v1/client";
import { ApiError } from "@/lib/api-client/v1/errors";
import type { TopupOrder, TopupOverview } from "@/lib/payments/types";
import { formatLimit } from "@/lib/utils/limit-helpers";

const TOPUPS_PATH = "/api/v1/me/top-ups";
const POLL_INTERVAL_MS = 5_000;
const MIN_CREDIT = 1;
const MAX_CREDIT = 1_000;

type OrderAction = { creditUsd: number } | { orderNo: string };

export function TopupCard({
  quota,
  children,
  onPaymentConfirmed,
}: {
  quota: MyUsageQuota | null;
  children?: ReactNode;
  onPaymentConfirmed?: () => void;
}) {
  const t = useTranslations("myUsage.topUp");
  const format = useFormatter();
  const router = useRouter();
  const id = useId();
  const queryClient = useQueryClient();
  // Keep account data isolated to this mounted card, including across login changes.
  const queryKey = ["my-top-ups", id] as const;
  const [amount, setAmount] = useState("10");
  const [selectedOrderNo, setSelectedOrderNo] = useState<string>();
  const orderHeading = useRef<HTMLHeadingElement>(null);
  const seenPaidOrders = useRef<Set<string> | null>(null);
  const mutation = useMutation({
    retry: false,
    mutationFn: async (action: OrderAction) => {
      await queryClient.cancelQueries({ queryKey });
      return "creditUsd" in action
        ? apiClient.post<TopupOrder>(TOPUPS_PATH, action)
        : apiClient.post<TopupOrder>(`${TOPUPS_PATH}/${encodeURIComponent(action.orderNo)}/sync`);
    },
    onSuccess: (order, action) => {
      queryClient.setQueryData<TopupOverview>(queryKey, (previous) => {
        if (!previous) return previous;
        const existing = previous.orders.some((item) => item.orderNo === order.orderNo);
        const orders = existing
          ? previous.orders.map((item) => (item.orderNo === order.orderNo ? order : item))
          : [order, ...previous.orders];
        return { ...previous, orders };
      });
      setSelectedOrderNo(order.orderNo);
      if ("orderNo" in action || order.status !== "pending") {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  const {
    data: overview,
    isPending,
    isError,
    error,
    isFetching,
    refetch,
  } = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      apiClient.get<TopupOverview>(TOPUPS_PATH, { cache: "no-store", signal }),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: !mutation.isPending,
    refetchInterval: (query) =>
      !mutation.isPending && query.state.data?.orders.some((order) => order.status === "pending")
        ? POLL_INTERVAL_MS
        : false,
  });

  const [isRefreshing, setIsRefreshing] = useState(false);
  const reload = async () => {
    setIsRefreshing(true);
    try {
      const result = await refetch();
      if (result.isSuccess) mutation.reset();
    } finally {
      setIsRefreshing(false);
    }
  };

  useEffect(() => {
    if (!overview) return;
    const paidOrders = new Set(
      overview.orders.filter((order) => order.status === "paid").map((order) => order.orderNo)
    );
    const previous = seenPaidOrders.current;
    seenPaidOrders.current = new Set([...(previous ?? []), ...paidOrders]);
    if (previous && [...paidOrders].some((number) => !previous.has(number))) {
      if (onPaymentConfirmed) onPaymentConfirmed();
      else router.refresh();
    }
  }, [overview, onPaymentConfirmed, router]);

  useEffect(() => {
    if (selectedOrderNo) {
      orderHeading.current?.focus({ preventScroll: true });
      orderHeading.current?.scrollIntoView({ block: "start" });
    }
  }, [selectedOrderNo]);

  const balanceUsd = overview?.balanceUsd ?? quota?.prepaidBalanceUsd ?? null;
  const prepaidActive =
    balanceUsd !== null || overview?.orders.some((order) => order.status === "paid");
  const fenPerUsd = overview?.fenPerUsd ?? null;
  const orders = overview?.orders ?? [];
  const pendingOrder = orders.find((order) => order.status === "pending");
  const selectedOrder =
    orders.find((order) => order.orderNo === selectedOrderNo) ?? pendingOrder ?? orders[0];
  const creditUsd = Number(amount);
  const validAmount = /^[0-9]+$/.test(amount) && creditUsd >= MIN_CREDIT && creditUsd <= MAX_CREDIT;
  const canCreate = fenPerUsd !== null && fenPerUsd > 0 && !isError;
  const createFailed = mutation.isError && "creditUsd" in mutation.variables;
  const busy = mutation.isPending || isRefreshing;

  const currency = (value: number, code: "USD" | "CNY", maxDecimals = 2) =>
    format.number(value, {
      style: "currency",
      currency: code,
      currencyDisplay: "code",
      minimumFractionDigits: 2,
      maximumFractionDigits: maxDecimals,
    });
  const createOrder = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canCreate && validAmount && !busy && !createFailed) mutation.mutate({ creditUsd });
  };

  // The environment admin token has no account. The server page also skips mounting it.
  const accountUnavailable = error instanceof ApiError && error.errorCode === "topup.user_required";

  return (
    <>
      {(!accountUnavailable || prepaidActive) && (
        <section
          aria-labelledby={`${id}-title`}
          className="space-y-5 rounded-lg border bg-card p-4 sm:p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 id={`${id}-title`} className="text-lg font-semibold tracking-tight">
                {t("title")}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {prepaidActive ? t("activeDescription") : t("description")}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void reload()}
              disabled={busy || isPending}
            >
              {t("reload")}
            </Button>
          </div>

          {prepaidActive && (
            <dl className="rounded-md bg-muted/60 px-4 py-3" aria-live="polite">
              <dt className="text-sm font-medium">{t("balance")}</dt>
              <dd className="mt-1 text-lg font-semibold tabular-nums">
                {balanceUsd === null
                  ? t("balanceUpdating")
                  : currency(Number(balanceUsd), "USD", 15)}
              </dd>
            </dl>
          )}

          {isPending && <p className="text-sm text-muted-foreground">{t("loading")}</p>}
          {isError && (
            <p role="alert" className="text-sm text-destructive">
              {t("loadError")}
            </p>
          )}
          {overview && !isError && !canCreate && (
            <p className="text-sm text-muted-foreground">{t("unavailable")}</p>
          )}
          {mutation.isError && (
            <p role="alert" className="text-sm text-destructive">
              {createFailed ? t("createError") : t("syncError")}
            </p>
          )}

          {!prepaidActive && (canCreate || selectedOrder?.status === "pending") && (
            <p className="max-w-prose rounded-md bg-muted/60 px-4 py-3 text-sm">
              {t("firstPayment")}
            </p>
          )}
          {canCreate && (
            <form className="space-y-3" noValidate onSubmit={createOrder}>
              <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-credit`}>{t("creditLabel")}</Label>
                  <Input
                    id={`${id}-credit`}
                    type="text"
                    inputMode="numeric"
                    value={amount}
                    onChange={(event) => setAmount(event.target.value)}
                    aria-describedby={`${id}-amount-hint`}
                    aria-invalid={!validAmount}
                    disabled={busy}
                  />
                </div>
                <dl className="space-y-1.5">
                  <dt className="text-sm font-medium">{t("payable")}</dt>
                  <dd className="min-h-9 rounded-md bg-muted/60 px-3 py-1.5 font-semibold tabular-nums">
                    {validAmount ? currency((creditUsd * fenPerUsd) / 100, "CNY") : t("noQuote")}
                  </dd>
                </dl>
                <Button type="submit" disabled={busy || !validAmount || createFailed}>
                  {mutation.isPending && "creditUsd" in mutation.variables
                    ? t("creating")
                    : t("create")}
                </Button>
              </div>
              <p id={`${id}-amount-hint`} className="text-sm text-muted-foreground">
                {t("amountHint", { min: MIN_CREDIT, max: MAX_CREDIT })}
              </p>
            </form>
          )}

          {selectedOrder && (
            <div className="space-y-4 border-t pt-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <h3
                    ref={orderHeading}
                    tabIndex={-1}
                    className="scroll-mt-24 text-sm font-semibold"
                  >
                    {t("orderHeading")}
                  </h3>
                  <p className="break-all text-sm text-muted-foreground">{selectedOrder.orderNo}</p>
                  <p role="status" className="text-sm font-medium">
                    {t(selectedOrder.status)}
                  </p>
                </div>
                {selectedOrder.status !== "paid" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => mutation.mutate({ orderNo: selectedOrder.orderNo })}
                  >
                    {mutation.isPending && "orderNo" in mutation.variables
                      ? t("syncing")
                      : t("sync")}
                  </Button>
                )}
              </div>
              <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
                <div>
                  <dt className="text-muted-foreground">{t("payable")}</dt>
                  <dd className="font-semibold tabular-nums">
                    {currency(selectedOrder.amountFen / 100, "CNY")}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t("creditLabel")}</dt>
                  <dd className="font-semibold tabular-nums">
                    {currency(selectedOrder.creditUsd, "USD")}
                  </dd>
                </div>
              </dl>
              {selectedOrder.status === "pending" &&
                (selectedOrder.qrUrl ? (
                  <PaymentQr key={selectedOrder.qrUrl} url={selectedOrder.qrUrl} />
                ) : (
                  <p className="text-sm text-muted-foreground">{t("qrUnavailable")}</p>
                ))}
              {selectedOrder.status === "paid" && isFetching && (
                <p className="text-sm text-muted-foreground">{t("balanceUpdating")}</p>
              )}
            </div>
          )}

          {orders.length > 1 && (
            <div className="space-y-1 border-t pt-4">
              <h3 className="text-sm font-semibold">{t("history")}</h3>
              <ul className="divide-y">
                {orders.map((order) => (
                  <li
                    key={order.orderNo}
                    className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="break-all">{order.orderNo}</p>
                      <p className="text-muted-foreground">
                        {format.dateTime(new Date(order.createdAt), {
                          dateStyle: "medium",
                          timeStyle: "short",
                        })}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="tabular-nums">{currency(order.amountFen / 100, "CNY")}</span>
                      <span>{t(order.status)}</span>
                      {order.status !== "paid" && order.orderNo !== selectedOrder?.orderNo && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={t("viewOrder", { orderNo: order.orderNo })}
                          onClick={() => setSelectedOrderNo(order.orderNo)}
                        >
                          {t("view")}
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
      {prepaidActive ? quota && <PrepaidConcurrency quota={quota} /> : children}
    </>
  );
}

function PaymentQr({ url }: { url: string }) {
  const t = useTranslations("myUsage.topUp");
  const [imageFailed, setImageFailed] = useState(false);

  return (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">{t("scan")}</p>
      {imageFailed ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-sm font-medium text-primary underline underline-offset-4"
        >
          {t("openQr")}
        </a>
      ) : (
        <Image
          src={url}
          alt={t("qrLabel")}
          width={184}
          height={184}
          unoptimized
          referrerPolicy="no-referrer"
          className="rounded-md border bg-white p-2"
          onError={() => setImageFailed(true)}
        />
      )}
    </div>
  );
}

function PrepaidConcurrency({ quota }: { quota: MyUsageQuota }) {
  const t = useTranslations("myUsage.quota");
  const format = useFormatter();
  const sessions = [
    {
      label: t("keyLevel"),
      current: quota.keyCurrentConcurrentSessions,
      limit: quota.keyLimitConcurrentSessions,
    },
    {
      label: t("userLevel"),
      current: quota.userCurrentConcurrentSessions,
      limit: quota.userLimitConcurrentSessions,
    },
  ];

  return (
    <div className="space-y-2 rounded-lg border bg-card p-4 text-sm">
      <h3 className="font-semibold">{t("concurrent")}</h3>
      <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        {sessions.map(({ label, current, limit }) => (
          <div key={label} className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular-nums">
              {format.number(current)} /{" "}
              {formatLimit(limit, (value) => format.number(value), t("unlimited"))}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
