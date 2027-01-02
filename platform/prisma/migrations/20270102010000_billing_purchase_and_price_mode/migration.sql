-- When an app was bought outright. Access then no longer follows any
-- subscription, so an older one that ends cannot take it away.
ALTER TABLE "app_tenants" ADD COLUMN "purchasedAt" TIMESTAMP(3);

-- Purchases made before this column existed, from the audit log. Only rows
-- still in good standing, and only where no subscription has been synced
-- since: such a row may have moved on to a plan that renews.
UPDATE "app_tenants" t
SET "purchasedAt" = p."at", "stripeSubscriptionId" = NULL
FROM (
    SELECT "tenantId", "detail"->>'appId' AS "appId", max("createdAt") AS "at"
    FROM "audit_events"
    WHERE "action" = 'billing.purchase_completed' AND "tenantId" IS NOT NULL
    GROUP BY 1, 2
) p
WHERE t."tenantId" = p."tenantId" AND t."appId" = p."appId" AND t."status" = 'ACTIVE'
  AND NOT EXISTS (
    SELECT 1 FROM "audit_events" s
    WHERE s."action" = 'billing.subscription_synced' AND s."tenantId" = p."tenantId"
      AND s."detail"->>'appId' = p."appId" AND s."createdAt" > p."at"
  );

-- The same tier is registered once in test mode and once in live mode during
-- a go-live, so the mode is part of what makes a price unique.
DROP INDEX "app_prices_appId_tier_interval_intervalCount_key";
CREATE UNIQUE INDEX "app_prices_appId_livemode_tier_interval_intervalCount_key"
    ON "app_prices"("appId", "livemode", "tier", "interval", "intervalCount");
