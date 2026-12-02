export interface TopupOrder {
  orderNo: string;
  amountFen: number;
  creditUsd: number;
  status: "pending" | "paid" | "expired";
  qrUrl: string | null;
  createdAt: string;
}

export interface TopupOverview {
  fenPerUsd: number | null;
  balanceUsd: string | null;
  orders: TopupOrder[];
}

export class TopupError extends Error {
  constructor(public readonly code: "disabled" | "busy" | "missing" | "gateway" | "mismatch") {
    super(code);
  }
}
