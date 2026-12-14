-- Per-workspace bounce counter, so the Contacts "Bounce" tile and segment show
-- the bounces of THIS workspace's sends. contacts.status is account-wide
-- (bounce suppression), which made every workspace show the same 2,105.
-- Maintained by the 0052 trigger, now also watching bounced_at.

alter table public.contact_workspace_data
  add column if not exists total_bounces integer not null default 0;

create or replace function public.recount_contact_workspace(p_contact uuid, p_workspace uuid)
returns void language sql security definer set search_path = public as $$
  update public.contact_workspace_data cwd
     set total_emails_sent   = agg.sent,
         total_emails_opened = agg.opened,
         total_replies       = agg.replied,
         total_bounces       = agg.bounced
    from (
      select count(*) filter (where sent_at is not null)::int         as sent,
             count(*) filter (where human_opened_at is not null)::int as opened,
             count(*) filter (where replied_at is not null)::int      as replied,
             count(*) filter (where bounced_at is not null)::int      as bounced
        from public.campaign_recipients
       where contact_id = p_contact and workspace_id = p_workspace
    ) agg
   where cwd.contact_id = p_contact and cwd.workspace_id = p_workspace
     and (cwd.total_emails_sent, cwd.total_emails_opened, cwd.total_replies, cwd.total_bounces)
         is distinct from (agg.sent, agg.opened, agg.replied, agg.bounced);
$$;

drop trigger if exists sync_contact_workspace_counters on public.campaign_recipients;
create trigger sync_contact_workspace_counters
  after insert or delete or update of sent_at, human_opened_at, replied_at, bounced_at, contact_id, workspace_id
  on public.campaign_recipients
  for each row execute function public.sync_contact_workspace_counters();

-- One-time backfill (only rows that bounced; the rest stay 0).
update public.contact_workspace_data cwd
   set total_bounces = agg.bounced
  from (
    select contact_id, workspace_id, count(*)::int as bounced
      from public.campaign_recipients
     where bounced_at is not null
     group by contact_id, workspace_id
  ) agg
 where cwd.contact_id = agg.contact_id and cwd.workspace_id = agg.workspace_id
   and cwd.total_bounces is distinct from agg.bounced;
