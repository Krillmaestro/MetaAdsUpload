// Mirror of drizzle/0040_profit.sql, bundled so the superadmin endpoint
// /api/admin/migrate can apply it in production.
export const MIGRATION_0040 = {
  name: "0040_profit",
  /** Read-only check: do the profit tables exist yet? */
  dryRun: `SELECT to_regclass('public.profit_orders') IS NOT NULL AS exists`,
  statements: [
    `CREATE TABLE IF NOT EXISTS "profit_orders" (
      "id" text PRIMARY KEY NOT NULL,
      "brand" text NOT NULL,
      "name" text NOT NULL,
      "created_at" timestamp with time zone NOT NULL,
      "cancelled_at" timestamp with time zone,
      "fulfilled" boolean DEFAULT false NOT NULL,
      "is_test" boolean DEFAULT false NOT NULL,
      "is_renewal" boolean DEFAULT false NOT NULL,
      "country_code" text,
      "presentment_currency" text,
      "total" double precision NOT NULL,
      "tax" double precision DEFAULT 0 NOT NULL,
      "shipping" double precision DEFAULT 0 NOT NULL,
      "discounts" double precision DEFAULT 0 NOT NULL,
      "fees" double precision,
      "lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
      "refunds" jsonb DEFAULT '[]'::jsonb NOT NULL,
      "disputes" jsonb DEFAULT '[]'::jsonb NOT NULL,
      "shop_updated_at" timestamp with time zone,
      "synced_at" timestamp with time zone DEFAULT now() NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS "profit_orders_brand_created_idx" ON "profit_orders" ("brand","created_at")`,
    `CREATE TABLE IF NOT EXISTS "profit_ad_spend" (
      "id" serial PRIMARY KEY NOT NULL,
      "ad_account_id" text NOT NULL,
      "campaign_id" text NOT NULL,
      "campaign_name" text NOT NULL,
      "day" date NOT NULL,
      "spend" double precision DEFAULT 0 NOT NULL,
      "impressions" integer DEFAULT 0 NOT NULL,
      "link_clicks" integer DEFAULT 0 NOT NULL,
      "purchases" integer DEFAULT 0 NOT NULL,
      "purchase_value" double precision DEFAULT 0 NOT NULL,
      "synced_at" timestamp with time zone DEFAULT now() NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "profit_ad_spend_key_idx" ON "profit_ad_spend" ("ad_account_id","campaign_id","day")`,
    `CREATE INDEX IF NOT EXISTS "profit_ad_spend_day_idx" ON "profit_ad_spend" ("ad_account_id","day")`,
    `CREATE TABLE IF NOT EXISTS "profit_settings" (
      "brand" text PRIMARY KEY NOT NULL,
      "settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
      "orders_synced_at" timestamp with time zone,
      "orders_watermark" timestamp with time zone,
      "ads_synced_at" timestamp with time zone,
      "last_error" text,
      "updated_at" timestamp with time zone DEFAULT now() NOT NULL
    )`,
  ],
};
