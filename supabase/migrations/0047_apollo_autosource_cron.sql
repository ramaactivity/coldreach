-- =============================================================================
-- ColdReach — Hourly Apollo auto-sourcing (spend monthly credits on new leads)
-- File: 0047_apollo_autosource_cron.sql
-- Created: 2026-12-07
--
-- ⚠ ONLY RUN AFTER /api/cron/apollo-autosource is deployed to Vercel.
--
-- Replace placeholders before running:
--   __APP_URL__       e.g., https://coldreach-beta.vercel.app
--   __CRON_SECRET__   value of CRON_SECRET env var (must match deployed app)
--
-- Schedule: minute 7 of every hour, 24/7 (reveals don't need business hours;
-- off the :00/:15/:30 marks the send/poll jobs use).
--
-- Opt-in per user (nothing runs without it):
--   UPDATE users SET preferences = preferences || jsonb_build_object(
--     'apollo_auto', jsonb_build_object('enabled', true, 'workspace_id', '<ws uuid>'))
--   WHERE id = '<user uuid>';
-- Pacing relies on users.apollo_credit_limit + apollo_cycle_reset_day matching
-- the real Apollo plan (limit 2500, renews on the 11th as of 2026-12).
-- =============================================================================

SELECT cron.schedule(
  'coldreach-apollo-autosource',
  '7 * * * *',
  $$
  SELECT net.http_get(
    url := '__APP_URL__/api/cron/apollo-autosource',
    headers := jsonb_build_object('X-Cron-Secret', '__CRON_SECRET__'),
    timeout_milliseconds := 60000
  );
  $$
);
