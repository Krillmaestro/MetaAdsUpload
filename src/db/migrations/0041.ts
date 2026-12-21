// Mirror of drizzle/0041_profit_subscriptions.sql, bundled so the superadmin endpoint
// /api/admin/migrate can apply it in production.
export const MIGRATION_0041 = {
  name: "0041_profit_subscriptions",
  /** Read-only check: does the subscriptions table exist yet? */
  dryRun: `SELECT to_regclass('public.profit_subscriptions') IS NOT NULL AS exists`,
  statements: [
    `CREATE TABLE IF NOT EXISTS "profit_subscriptions" (
      "id" text PRIMARY KEY NOT NULL,
      "brand" text NOT NULL,
      "status" text NOT NULL,
      "created_at" timestamp with time zone NOT NULL,
      "next_billing_at" timestamp with time zone,
      "cancelled_at" timestamp with time zone,
      "paused_at" timestamp with time zone,
      "price" double precision DEFAULT 0 NOT NULL,
      "currency" text,
      "lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
      "interval_days" integer DEFAULT 28 NOT NULL,
      "billing_error" text,
      "paid_renewals" integer DEFAULT 0 NOT NULL,
      "last_paid_at" timestamp with time zone,
      "country_code" text,
      "synced_at" timestamp with time zone DEFAULT now() NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS "profit_subscriptions_brand_status_idx" ON "profit_subscriptions" ("brand","status")`,
    `ALTER TABLE "profit_settings" ADD COLUMN IF NOT EXISTS "subs_synced_at" timestamp with time zone`,
    `ALTER TABLE "profit_settings" ADD COLUMN IF NOT EXISTS "subs_meta" jsonb`,
    `ALTER TABLE "profit_settings" ADD COLUMN IF NOT EXISTS "shop_credentials" jsonb`,
  ],
} as const;
