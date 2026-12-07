-- =============================================================================
-- ColdReach — enqueue specific contacts into a send queue
-- File: 0048_enqueue_contacts.sql
-- Created: 2026-12-07
--
-- The Apollo auto-sourcer reveals ~2,500 fresh leads a month. Most queues run
-- the "deliverable" audience (only addresses already delivered 3+ days ago),
-- so brand-new leads would never be picked by refill_queue, and queues with a
-- big backlog don't refill for weeks anyway. Apollo-"verified" leads are
-- already proven deliverable, so the sourcer pushes them straight into the
-- matching business's queues with a priority above the old pool (0–100) and
-- below replied contacts (500/1000).
--
-- Safety: the queue-runner re-checks every recipient at send time (contact
-- status, permanent bounce suppression, Tetra Ops stops, cross-workspace
-- dedup, per-domain cap), so enqueueing here can't bypass those.
-- Counters are resynced the same way refill_queue does it.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.enqueue_contacts(
  p_queue_id uuid,
  p_contact_ids uuid[],
  p_priority integer DEFAULT 300
) RETURNS integer
LANGUAGE plpgsql
AS $function$
DECLARE
  q RECORD;
  inserted integer;
BEGIN
  SELECT id, user_id, workspace_id INTO q FROM public.send_queues WHERE id = p_queue_id;
  IF NOT FOUND THEN RETURN 0; END IF;

  WITH ins AS (
    INSERT INTO public.queue_recipients
      (queue_id, contact_id, user_id, workspace_id, status, priority, shuffle_key)
    SELECT p_queue_id, c.id, q.user_id, q.workspace_id, 'pending', p_priority,
           (floor(random() * 1000000000))::int
      FROM public.contacts c
     WHERE c.id = ANY(p_contact_ids)
       AND c.user_id = q.user_id
       AND c.deleted_at IS NULL
       AND c.archived_at IS NULL
       AND c.status = 'active'
    ON CONFLICT (queue_id, contact_id) DO NOTHING
    RETURNING 1
  )
  SELECT COUNT(*) INTO inserted FROM ins;

  UPDATE public.send_queues s
     SET total_in_queue = r.total,
         total_pending = r.pend,
         total_sent = r.sent
    FROM (SELECT COUNT(*) total,
                 COUNT(*) FILTER (WHERE status = 'pending') pend,
                 COUNT(*) FILTER (WHERE status = 'sent') sent
            FROM public.queue_recipients WHERE queue_id = p_queue_id) r
   WHERE s.id = p_queue_id;

  RETURN inserted;
END;
$function$;

REVOKE ALL ON FUNCTION public.enqueue_contacts(uuid, uuid[], integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_contacts(uuid, uuid[], integer) TO service_role;
