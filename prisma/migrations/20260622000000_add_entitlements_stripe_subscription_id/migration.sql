-- Movie Game — Phase 2 — P2-S6 schema addition
-- Migration: 20260622000000_add_entitlements_stripe_subscription_id
--
-- Adds:
--   entitlements.stripe_subscription_id — Stripe subscription ID for recurring plans;
--                                         null for one-time purchases.
--
-- Apply with:
--   npx prisma migrate deploy  (production)
--   npx prisma migrate dev     (development)

ALTER TABLE "entitlements"
  ADD COLUMN "stripe_subscription_id" TEXT;
