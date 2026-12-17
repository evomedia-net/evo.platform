-- Each app's own Stripe billing-portal configuration (#366).
--
-- Null until the first time one of the app's customers opens "Manage
-- billing", when the platform creates it from the app's prices. Without it the
-- portal fell back to the Stripe account's default configuration, which on a
-- shared account belongs to another product.
ALTER TABLE "apps" ADD COLUMN "stripePortalConfigId" TEXT;
