-- Meta Muse connector credentials and human approval ledger.
-- Apply this migration in Supabase before enabling /api/muse/v1.

create table if not exists public.muse_connector_tokens (
  id uuid primary key default gen_random_uuid(),
  captain_id uuid not null references public.captains(id) on delete cascade,
  token_hash text not null unique,
  scopes jsonb not null default '[]'::jsonb,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists muse_connector_tokens_captain_idx
  on public.muse_connector_tokens(captain_id, created_at desc);

create table if not exists public.muse_approvals (
  id uuid primary key default gen_random_uuid(),
  captain_id uuid not null references public.captains(id) on delete cascade,
  connector_token_id uuid references public.muse_connector_tokens(id) on delete set null,
  request_type text not null check (request_type in ('close_order','reopen_order','reply_accept','reply_completion')),
  order_id text not null references public.orders(id) on delete cascade,
  payload jsonb not null,
  payload_hash text not null,
  status text not null default 'pending' check (status in ('pending','approved','rejected','expired','executed')),
  expires_at timestamptz not null,
  approved_at timestamptz,
  approved_by uuid references public.captains(id) on delete set null,
  executed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists muse_approvals_captain_status_idx
  on public.muse_approvals(captain_id, status, created_at desc);

create index if not exists muse_approvals_expiry_idx
  on public.muse_approvals(expires_at) where status = 'pending';

alter table public.muse_connector_tokens enable row level security;
alter table public.muse_approvals enable row level security;
-- No anon/authenticated policies: only the trusted Orderi server accesses these tables.
