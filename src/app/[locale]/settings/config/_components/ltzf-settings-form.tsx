"use client";

import { useTranslations } from "next-intl";
import { type FormEvent, useEffect, useId, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { apiClient } from "@/lib/api-client/v1/client";
import { isApiError } from "@/lib/api-client/v1/errors";
import type { LtzfSettingsUpdate, LtzfSettingsView } from "@/lib/payments/ltzf-settings-types";

import {
  isLtzfMerchantId,
  LTZF_NOTIFY_PATH,
  parseLtzfNotifyUrl,
  parseLtzfPrice,
} from "@/lib/payments/ltzf-validation";

const SETTINGS_PATH = "/api/v1/system/settings/ltzf";
const errorFields = {
  invalid_merchant: "merchantId",
  invalid_callback: "notifyUrl",
  invalid_price: "cnyPerUsd",
  secret_required: "secret",
  invalid_secret: "secret",
  storage_key_unavailable: null,
} as const;

type SettingsError = keyof typeof errorFields;
type LoadState =
  | { status: "loading" }
  | { status: "failed"; error: SettingsError | "loadFailed" }
  | { status: "ready"; settings: LtzfSettingsView };

function getSettingsError(error: unknown): SettingsError | undefined {
  if (!isApiError(error) || !error.errorCode.startsWith("ltzf_settings.")) return;
  const code = error.errorCode.slice("ltzf_settings.".length);
  if (Object.hasOwn(errorFields, code)) return code as SettingsError;
}

function validate(update: LtzfSettingsUpdate, hasSecret: boolean): SettingsError | undefined {
  const { enabled, merchantId, notifyUrl, cnyPerUsd, secret } = update;

  if ((enabled || merchantId) && !isLtzfMerchantId(merchantId)) return "invalid_merchant";
  if ((enabled || notifyUrl) && !parseLtzfNotifyUrl(notifyUrl)) return "invalid_callback";
  if ((enabled || cnyPerUsd) && !parseLtzfPrice(cnyPerUsd)) return "invalid_price";
  if (secret !== undefined && !secret.trim()) return "invalid_secret";
  if (enabled && !hasSecret && secret === undefined) return "secret_required";
}

export function LtzfSettingsForm() {
  const t = useTranslations("settings.config.ltzf");
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const { status } = load;

  useEffect(() => {
    if (status !== "loading") return;

    const controller = new AbortController();
    void apiClient
      .get<LtzfSettingsView>(SETTINGS_PATH, { cache: "no-store", signal: controller.signal })
      .then((settings) => {
        if (controller.signal.aborted) return;
        const suggestion = window.location.origin + LTZF_NOTIFY_PATH;
        setLoad({
          status: "ready",
          settings: {
            ...settings,
            notifyUrl: settings.notifyUrl || (parseLtzfNotifyUrl(suggestion) ? suggestion : ""),
          },
        });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setLoad({ status: "failed", error: getSettingsError(error) ?? "loadFailed" });
        }
      });
    return () => controller.abort();
  }, [status]);

  if (load.status === "loading") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t("loading")}
      </p>
    );
  }

  if (load.status === "failed") {
    return (
      <div className="space-y-3">
        <Alert variant="destructive">{t(`errors.${load.error}`)}</Alert>
        <Button type="button" variant="outline" onClick={() => setLoad({ status: "loading" })}>
          {t("retry")}
        </Button>
      </div>
    );
  }

  return <LtzfSettingsFields initial={load.settings} />;
}

function LtzfSettingsFields({ initial }: { initial: LtzfSettingsView }) {
  const t = useTranslations("settings.config.ltzf");
  const id = useId();
  const [settings, setSettings] = useState(initial);
  const [secret, setSecret] = useState("");
  const [savedMerchantId, setSavedMerchantId] = useState(initial.merchantId);
  const hasSecret = settings.hasSecret && settings.merchantId.trim() === savedMerchantId;
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<SettingsError | "saveFailed">();
  const errorField = error && error !== "saveFailed" ? errorFields[error] : undefined;

  function clearFeedback() {
    setSaved(false);
    setError(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    clearFeedback();

    const update: LtzfSettingsUpdate = {
      enabled: settings.enabled,
      merchantId: settings.merchantId.trim(),
      notifyUrl: settings.notifyUrl.trim(),
      cnyPerUsd: settings.cnyPerUsd.trim().replace(",", "."),
      ...(secret ? { secret } : {}),
    };
    const invalid = validate(update, hasSecret);
    if (invalid) {
      setError(invalid);
      return;
    }

    setSaving(true);
    try {
      const updated = await apiClient.put<LtzfSettingsView>(SETTINGS_PATH, update);
      setSettings(updated);
      setSavedMerchantId(updated.merchantId);
      setSecret("");
      setSaved(true);
    } catch (error) {
      setError(getSettingsError(error) ?? "saveFailed");
    } finally {
      setSaving(false);
    }
  }

  const fields = [
    { name: "merchantId", type: "text", hint: undefined },
    { name: "secret", type: "password", hint: hasSecret ? "keepSecret" : "newSecret" },
    { name: "notifyUrl", type: "url", hint: "notifyUrlHint" },
    { name: "cnyPerUsd", type: "text", hint: "cnyPerUsdHint" },
  ] as const;

  return (
    <form noValidate onSubmit={save} className="space-y-4">
      <fieldset disabled={saving} className="min-w-0 space-y-4">
        <div className="flex items-start justify-between gap-4 rounded-lg border bg-muted/30 p-4">
          <div className="space-y-1">
            <Label htmlFor={`${id}-enabled`}>{t("enabled")}</Label>
            <p id={`${id}-enabled-hint`} className="text-sm text-muted-foreground">
              {t("enabledHint")}
            </p>
          </div>
          <Switch
            id={`${id}-enabled`}
            aria-describedby={`${id}-enabled-hint`}
            checked={settings.enabled}
            disabled={saving}
            onCheckedChange={(enabled) => {
              clearFeedback();
              setSettings((current) => ({ ...current, enabled }));
            }}
          />
        </div>
        <p className="text-sm text-muted-foreground">{t(`source.${settings.source}`)}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          {fields.map(({ name, type, hint }) => {
            const fieldId = `${id}-${name}`;
            const fieldError = errorField === name && error;
            return (
              <div key={name} className="min-w-0 space-y-2">
                <Label htmlFor={fieldId}>{t(name)}</Label>
                <Input
                  id={fieldId}
                  type={type}
                  inputMode={name === "cnyPerUsd" ? "decimal" : undefined}
                  autoComplete={name === "secret" ? "new-password" : "off"}
                  aria-required={settings.enabled && (name !== "secret" || !hasSecret)}
                  aria-invalid={!!fieldError}
                  aria-describedby={
                    [hint && `${fieldId}-hint`, fieldError && `${fieldId}-error`]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  value={name === "secret" ? secret : settings[name]}
                  onChange={(event) => {
                    const { value } = event.currentTarget;
                    clearFeedback();
                    if (name === "secret") setSecret(value);
                    else setSettings((current) => ({ ...current, [name]: value }));
                  }}
                />
                {hint && (
                  <p id={`${fieldId}-hint`} className="text-sm text-muted-foreground">
                    {t(hint, { path: LTZF_NOTIFY_PATH })}
                  </p>
                )}
                {fieldError && (
                  <p id={`${fieldId}-error`} role="alert" className="text-sm text-destructive">
                    {t(`errors.${fieldError}`)}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </fieldset>
      {error && !errorField && <Alert variant="destructive">{t(`errors.${error}`)}</Alert>}
      {saved && (
        <p role="status" className="text-sm text-muted-foreground">
          {t("saved")}
        </p>
      )}
      <Button type="submit" disabled={saving}>
        {t(saving ? "saving" : "save")}
      </Button>
    </form>
  );
}
