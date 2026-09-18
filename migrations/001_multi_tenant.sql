-- MonSys 001 — convert the shared single-tenant schema into a per-account one.
--
-- Every row of user data gains an owner_id. Existing rows are handed to the
-- oldest account (the original admin) so nothing is orphaned. Safe to re-run.
--
-- Run this in: Supabase dashboard > MonSys > SQL Editor > New query > Run.

begin;

-- 1. Accounts gain an email login and a link back to the account they belong
--    to. owner_id = own id for an account owner; a future invited teammate
--    would point at the owner instead.
alter table app_users add column if not exists email text;
alter table app_users add column if not exists owner_id uuid references app_users(id) on delete cascade;
create unique index if not exists app_users_email_key on app_users (lower(email)) where email is not null;

update app_users set owner_id = id where owner_id is null;

-- 2. Data tables gain their owner.
alter table sites  add column if not exists owner_id uuid references app_users(id) on delete cascade;
alter table nodes  add column if not exists owner_id uuid references app_users(id) on delete cascade;
alter table events add column if not exists owner_id uuid references app_users(id) on delete cascade;

update sites  set owner_id = (select id from app_users order by created_at limit 1) where owner_id is null;
update nodes  set owner_id = (select id from app_users order by created_at limit 1) where owner_id is null;
update events set owner_id = (select id from app_users order by created_at limit 1) where owner_id is null;

alter table sites  alter column owner_id set not null;
alter table nodes  alter column owner_id set not null;
alter table events alter column owner_id set not null;

create index if not exists sites_owner_idx  on sites  (owner_id);
create index if not exists nodes_owner_idx  on nodes  (owner_id);
create index if not exists events_owner_idx on events (owner_id, at desc);

-- 3. reports was keyed by day alone, which would collide the moment a second
--    account generated its own daily report. Re-key it per account.
alter table reports add column if not exists owner_id uuid references app_users(id) on delete cascade;
update reports set owner_id = (select id from app_users order by created_at limit 1) where owner_id is null;
alter table reports alter column owner_id set not null;
alter table reports drop constraint if exists reports_pkey;
alter table reports add primary key (owner_id, day);

-- 4. settings was a deliberate single-row table (id boolean check id). Each
--    account now carries its own thresholds and notification preferences.
alter table settings add column if not exists owner_id uuid references app_users(id) on delete cascade;
update settings set owner_id = (select id from app_users order by created_at limit 1) where owner_id is null;
alter table settings alter column owner_id set not null;
alter table settings drop constraint if exists settings_pkey;
alter table settings drop column if exists id;
alter table settings add primary key (owner_id);

commit;
