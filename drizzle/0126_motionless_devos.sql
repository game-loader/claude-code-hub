CREATE TABLE IF NOT EXISTS "ltzf_merchant_credentials" (
	"merchant_id" varchar(64) PRIMARY KEY NOT NULL,
	"encrypted_secret" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ltzf_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean NOT NULL,
	"merchant_id" varchar(64) NOT NULL,
	"notify_url" text NOT NULL,
	"fen_per_usd" integer,
	CONSTRAINT "ltzf_settings_singleton" CHECK ("ltzf_settings"."id" = 1),
	CONSTRAINT "ltzf_settings_price_range" CHECK ("ltzf_settings"."fen_per_usd" BETWEEN 1 AND 99999)
);
