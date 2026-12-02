CREATE TABLE IF NOT EXISTS "prepaid_wallets" (
	"user_id" integer PRIMARY KEY NOT NULL CONSTRAINT "prepaid_wallets_user_id_users_id_fk" REFERENCES "users"("id"),
	"balance_usd" numeric(30, 15) NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "quota_topups" (
	"order_no" varchar(32) PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL CONSTRAINT "quota_topups_user_id_users_id_fk" REFERENCES "users"("id"),
	"merchant_id" varchar(64) NOT NULL,
	"amount_fen" integer NOT NULL,
	"credit_usd" integer NOT NULL,
	"qr_url" text,
	"provider_order_no" varchar(128),
	"pay_no" varchar(128),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	CONSTRAINT "quota_topups_positive_amount" CHECK ("quota_topups"."amount_fen" > 0 AND "quota_topups"."credit_usd" > 0)
);
--> statement-breakpoint
ALTER TABLE "message_request" ADD COLUMN IF NOT EXISTS "prepaid_billing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_quota_topups_user_created" ON "quota_topups" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_quota_topups_provider_order" ON "quota_topups" USING btree ("merchant_id","provider_order_no");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_quota_topups_payment" ON "quota_topups" USING btree ("merchant_id","pay_no");
--> statement-breakpoint
-- Use the same non-billable cases as the usage ledger. Request costs already include
-- pricing and multipliers. Deleting a log or resetting statistics does not refund money.
CREATE OR REPLACE FUNCTION cch_prepaid_charge(cost numeric, blocked varchar, replay boolean, endpoint varchar)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN blocked IS NULL AND NOT replay
    AND lower(rtrim(coalesce(endpoint, ''), '/')) NOT IN ('/v1/messages/count_tokens', '/v1/responses/compact')
    THEN greatest(0, cost) ELSE 0 END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION cch_settle_prepaid_request() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delta numeric := cch_prepaid_charge(NEW.cost_usd, NEW.blocked_by, NEW.is_replay, NEW.endpoint);
BEGIN
  IF TG_OP = 'UPDATE' THEN
    delta := delta - cch_prepaid_charge(OLD.cost_usd, OLD.blocked_by, OLD.is_replay, OLD.endpoint);
  END IF;
  IF delta <> 0 THEN
    UPDATE prepaid_wallets SET balance_usd = balance_usd - delta WHERE user_id = NEW.user_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Prepaid wallet missing for request %', NEW.id;
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_settle_prepaid_request
AFTER INSERT OR UPDATE OF cost_usd, blocked_by, is_replay, endpoint ON message_request
FOR EACH ROW WHEN (NEW.prepaid_billing) EXECUTE FUNCTION cch_settle_prepaid_request();
