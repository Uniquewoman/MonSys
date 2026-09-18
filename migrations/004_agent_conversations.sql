-- MonSys 004 — named, switchable chat threads for the AI assistant.
--
-- Until now every message for an account lived in one endless stream.
-- This splits it into conversations: each gets its own id and a title taken
-- from its first message, so the sidebar can list past chats by topic and
-- let someone reopen and continue any of them, or start a fresh one.
--
-- Run this in: Supabase dashboard > MonSys > SQL Editor > New query > Run.

begin;

create table if not exists agent_conversations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references app_users(id) on delete cascade,
  title text not null default 'New chat',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists agent_conversations_owner_idx on agent_conversations (owner_id, updated_at desc);

alter table agent_messages add column if not exists conversation_id uuid references agent_conversations(id) on delete cascade;

create index if not exists agent_messages_conversation_idx on agent_messages (conversation_id, at);

-- Backfill: messages that predate this migration have no conversation yet.
-- Group each account's orphaned messages into one conversation, titled from
-- the earliest one, so nothing already said becomes unreachable.
do $$
declare
  r record;
  new_conv_id uuid;
  first_msg text;
begin
  for r in select distinct owner_id from agent_messages where conversation_id is null loop
    select content into first_msg from agent_messages
      where owner_id = r.owner_id and conversation_id is null and role = 'user'
      order by at asc limit 1;

    insert into agent_conversations (owner_id, title)
      values (r.owner_id, coalesce(left(first_msg, 60), 'Earlier conversation'))
      returning id into new_conv_id;

    update agent_messages set conversation_id = new_conv_id
      where owner_id = r.owner_id and conversation_id is null;
  end loop;
end $$;

alter table agent_messages alter column conversation_id set not null;

commit;
