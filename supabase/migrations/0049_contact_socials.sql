-- =============================================================================
-- ColdReach — phone / LinkedIn / social columns on contacts
-- File: 0049_contact_socials.sql
-- Created: 2026-12-07
--
-- Apollo returns these for free with every email reveal (and its CSV export
-- carries them), but contacts had nowhere to keep them, so they were thrown
-- away — and re-revealing costs a credit again. `phone` already exists and
-- stays the person's own number (mobile / direct dial); the company
-- switchboard goes to company_phone so WhatsApp outreach never dials a
-- reception desk by mistake. All nullable → additive, no backfill needed.
-- =============================================================================

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS company_phone TEXT,
  ADD COLUMN IF NOT EXISTS linkedin_url TEXT,
  ADD COLUMN IF NOT EXISTS instagram_url TEXT,
  ADD COLUMN IF NOT EXISTS facebook_url TEXT,
  ADD COLUMN IF NOT EXISTS twitter_url TEXT,
  ADD COLUMN IF NOT EXISTS city TEXT;
