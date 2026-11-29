-- Review and apply by hand only. No live SQL is executed by this change.
-- Existing gallery_likes is keyed by item_id; existing rows/counts are preserved.
create table public.album_like_receipts (
  gallery text not null check (gallery ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  item_id text not null check (item_id ~ '^[A-Za-z0-9_-]{1,80}$'),
  token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  ip_hash text not null check (ip_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  primary key (gallery, item_id, token_hash)
);
create index album_like_receipts_rate_idx on public.album_like_receipts (ip_hash, gallery, item_id, created_at);
alter table public.album_like_receipts enable row level security;
revoke all on public.album_like_receipts from public, anon, authenticated;
grant select, insert on public.album_like_receipts to service_role;

-- Invoker rights, callable only by the server role. Receipt and increment commit together.
create function public.album_like(p_gallery text, p_item_id text, p_token_hash text, p_ip_hash text)
returns table (count integer, added boolean, limited boolean)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  current_count integer;
begin
  if p_gallery is null or p_gallery !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    or p_item_id is null or p_item_id !~ '^[A-Za-z0-9_-]{1,80}$'
    or p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
    or p_ip_hash is null or p_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid album like';
  end if;
  -- Serialize even a previously unseen item, across serverless instances.
  perform pg_advisory_xact_lock(hashtextextended('album-like:' || p_item_id, 0));
  select coalesce(g.count, 0) into current_count from public.gallery_likes g where g.item_id = p_item_id;
  current_count := coalesce(current_count, 0);
  if exists (select 1 from public.album_like_receipts r where r.gallery = p_gallery and r.item_id = p_item_id and r.token_hash = p_token_hash) then
    return query select current_count, false, false;
    return;
  end if;
  if (select count(*) from public.album_like_receipts r where r.ip_hash = p_ip_hash and r.gallery = p_gallery and r.item_id = p_item_id and r.created_at > now() - interval '60 seconds') >= 10 then
    return query select current_count, false, true;
    return;
  end if;
  insert into public.album_like_receipts (gallery, item_id, token_hash, ip_hash)
    values (p_gallery, p_item_id, p_token_hash, p_ip_hash);
  insert into public.gallery_likes as g (item_id, count) values (p_item_id, 1)
    on conflict (item_id) do update set count = coalesce(g.count, 0) + 1
    returning g.count into current_count;
  return query select current_count, true, false;
end;
$$;
revoke all on function public.album_like(text, text, text, text) from public, anon, authenticated;
grant execute on function public.album_like(text, text, text, text) to service_role;
