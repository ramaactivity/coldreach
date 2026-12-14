-- contact_workspace_data.total_emails_sent / total_emails_opened / total_replies
-- were never written by any send, open or reply path, so the Contacts page's
-- "Dibalas" / "Dibuka" tiles and the "Sudah dibalas" filter were always 0 and
-- the contact detail page showed 0 sent/opened/replied.
--
-- Derive them from campaign_recipients (the row every send, follow-up, open,
-- reply and bounce already writes) with a trigger, so no app path can forget.
-- Opens count human-confirmed opens only, same as the dashboard's open rate.

create or replace function public.recount_contact_workspace(p_contact uuid, p_workspace uuid)
returns void language sql security definer set search_path = public as $$
  update public.contact_workspace_data cwd
     set total_emails_sent   = agg.sent,
         total_emails_opened = agg.opened,
         total_replies       = agg.replied
    from (
      select count(*) filter (where sent_at is not null)::int         as sent,
             count(*) filter (where human_opened_at is not null)::int as opened,
             count(*) filter (where replied_at is not null)::int      as replied
        from public.campaign_recipients
       where contact_id = p_contact and workspace_id = p_workspace
    ) agg
   where cwd.contact_id = p_contact and cwd.workspace_id = p_workspace
     and (cwd.total_emails_sent, cwd.total_emails_opened, cwd.total_replies)
         is distinct from (agg.sent, agg.opened, agg.replied);
$$;

create or replace function public.sync_contact_workspace_counters()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op <> 'DELETE' then
    perform public.recount_contact_workspace(new.contact_id, new.workspace_id);
  end if;
  -- Delete, or a duplicate merge re-pointing the row: recount the old owner too.
  if tg_op = 'DELETE' or (old.contact_id, old.workspace_id) is distinct from (new.contact_id, new.workspace_id) then
    perform public.recount_contact_workspace(old.contact_id, old.workspace_id);
  end if;
  return null;
end;
$$;

drop trigger if exists sync_contact_workspace_counters on public.campaign_recipients;
create trigger sync_contact_workspace_counters
  after insert or delete or update of sent_at, human_opened_at, replied_at, contact_id, workspace_id
  on public.campaign_recipients
  for each row execute function public.sync_contact_workspace_counters();

-- One-time backfill of every existing row (rows already right are skipped).
update public.contact_workspace_data cwd
   set total_emails_sent   = agg.sent,
       total_emails_opened = agg.opened,
       total_replies       = agg.replied
  from (
    select contact_id, workspace_id,
           count(*) filter (where sent_at is not null)::int         as sent,
           count(*) filter (where human_opened_at is not null)::int as opened,
           count(*) filter (where replied_at is not null)::int      as replied
      from public.campaign_recipients
     group by contact_id, workspace_id
  ) agg
 where cwd.contact_id = agg.contact_id and cwd.workspace_id = agg.workspace_id
   and (cwd.total_emails_sent, cwd.total_emails_opened, cwd.total_replies)
       is distinct from (agg.sent, agg.opened, agg.replied);
