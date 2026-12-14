-- The Sent page reads one workspace's sends of the last 30 days, newest first.
-- Without this index Postgres walked every queue_recipients row of the user
-- (≈94k across all workspaces) via the user_id index: 4.8 s, and under load it
-- hit the 8 s statement timeout and dragged other pages down with it.
create index if not exists idx_queue_recipients_ws_sent
  on public.queue_recipients (workspace_id, sent_at desc)
  where sent_at is not null;
