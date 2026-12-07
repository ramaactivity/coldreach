-- Per-mailbox switch for "Beresin Inbox": ColdReach labels its own traffic in
-- Gmail (bounce, auto-reply, refusal, hot lead, answered) and archives the
-- noise so real replies stop drowning. Owner approved default ON (2026-12-07).
alter table public.email_accounts
  add column if not exists inbox_tidy boolean not null default true;
