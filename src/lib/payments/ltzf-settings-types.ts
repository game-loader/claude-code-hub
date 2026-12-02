export interface LtzfSettingsView {
  source: "environment" | "database";
  enabled: boolean;
  merchantId: string;
  notifyUrl: string;
  cnyPerUsd: string;
  hasSecret: boolean;
}

export interface LtzfSettingsUpdate {
  enabled: boolean;
  merchantId: string;
  notifyUrl: string;
  cnyPerUsd: string;
  secret?: string;
}

export class LtzfSettingsError extends Error {
  constructor(
    public readonly reason:
      | "invalid_merchant"
      | "invalid_callback"
      | "invalid_price"
      | "secret_required"
      | "invalid_secret"
      | "storage_key_unavailable"
  ) {
    super(reason);
  }
}
