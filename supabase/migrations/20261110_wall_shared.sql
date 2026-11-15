-- Shared GameWall settings (Day Planner, saved layouts, presets, pinned teams...):
-- one document per wall so every paired device sees the same ones, even while the
-- wall computer is off.
--
-- data = { "<setting>": { "v": <value>, "t": <ms since epoch it last changed> }, ... }
-- Like the other wall_* tables this is service-role only (RLS on, no policies).

create table if not exists public.wall_shared (
  device_id uuid primary key references public.wall_devices(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.wall_shared enable row level security;
revoke all on public.wall_shared from anon, authenticated;

-- Merges entries into a wall's document under a row lock, so two devices saving at the
-- same moment can't overwrite each other's settings.
--   p_stamp = true  (a phone saved): each entry gets a server time later than what is stored.
--   p_stamp = false (the wall syncing): an entry replaces the stored one only if it is newer.
-- Returns the merged document.
create or replace function public.wall_shared_merge(p_device uuid, p_patch jsonb, p_stamp boolean default false)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  cur jsonb;
  k text;
  v jsonb;
  cur_t bigint;
  new_t bigint;
  now_ms bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  insert into public.wall_shared (device_id) values (p_device) on conflict (device_id) do nothing;
  select data into cur from public.wall_shared where device_id = p_device for update;

  for k, v in select key, value from jsonb_each(p_patch) loop
    cur_t := coalesce((cur -> k ->> 't')::bigint, 0);
    if p_stamp then
      new_t := greatest(now_ms, cur_t + 1);
    else
      new_t := coalesce((v ->> 't')::bigint, 0);
      continue when new_t <= cur_t;
    end if;
    cur := jsonb_set(cur, array[k], jsonb_build_object('v', v -> 'v', 't', new_t), true);
  end loop;

  update public.wall_shared set data = cur, updated_at = now() where device_id = p_device;
  return cur;
end;
$$;

revoke all on function public.wall_shared_merge(uuid, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.wall_shared_merge(uuid, jsonb, boolean) to service_role;
