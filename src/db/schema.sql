-- The sample SaaS: field-service companies (organizations), their people, customers, jobs and invoices.
-- Plain Postgres 17. Tests and the local server run it in PGlite.

create table orgs (
  id text primary key,                         -- a short slug: 'alder'
  name text not null,
  job_prefix text not null unique,             -- job numbers read 'ALD-1042'
  mcp_enabled boolean not null default true,   -- the off switch for AI access to this organization
  mcp_calls_per_minute integer not null default 60 check (mcp_calls_per_minute > 0)
);

create table users (
  id text primary key,                         -- 'u_maya'
  email text not null unique,
  name text not null,
  password_hash text not null                  -- scrypt, see src/auth/passwords.ts
);

create table memberships (
  org_id text not null references orgs,
  user_id text not null references users,
  role text not null check (role in ('owner', 'dispatcher', 'technician', 'bookkeeper')),
  primary key (org_id, user_id)
);

-- Tenant data. Every row carries org_id, and every reference to another tenant row includes org_id in the
-- foreign key, so a job can't point at another organization's customer even through a bug.

create table customers (
  id uuid primary key default gen_random_uuid(),
  org_id text not null references orgs,
  name text not null,
  phone text not null,
  email text not null,
  address text not null,
  unique (org_id, id)
);

create table jobs (
  id uuid primary key default gen_random_uuid(),
  org_id text not null references orgs,
  number text not null,                        -- 'ALD-1042', what people say out loud
  customer_id uuid not null,
  title text not null,
  description text not null default '',
  status text not null check (status in ('scheduled', 'in_progress', 'completed', 'cancelled')),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'urgent')),
  scheduled_for date not null,
  assigned_to text,
  internal_notes text not null default '',
  created_by text not null,
  created_via text not null default 'app' check (created_via in ('app', 'mcp')),
  created_at timestamptz not null default now(),
  unique (org_id, number),
  unique (org_id, id),
  foreign key (org_id, customer_id) references customers (org_id, id),
  foreign key (org_id, assigned_to) references memberships (org_id, user_id),
  foreign key (org_id, created_by) references memberships (org_id, user_id)
);

create table invoices (
  id uuid primary key default gen_random_uuid(),
  org_id text not null references orgs,
  job_id uuid not null,
  number text not null,
  amount_cents integer not null check (amount_cents >= 0),
  status text not null check (status in ('draft', 'sent', 'paid', 'void')),
  issued_on date,
  due_on date,
  paid_on date,
  unique (org_id, number),
  foreign key (org_id, job_id) references jobs (org_id, id)
);

create index jobs_org_scheduled on jobs (org_id, scheduled_for);
create index invoices_org_job on invoices (org_id, job_id);

-- The second lock. Tool queries run as tenant_app inside a transaction that sets app.org_id, and these
-- policies hide every other organization's rows even if a query forgets its own org_id filter.
-- (src/db/index.ts: withTenant)

create role tenant_app nologin noinherit;
grant usage on schema public to tenant_app;
grant select on orgs, customers, jobs, invoices, memberships to tenant_app;
grant select (id, name) on users to tenant_app;     -- names only: no emails, no password hashes
grant insert on jobs to tenant_app;

alter table orgs enable row level security;
alter table memberships enable row level security;
alter table users enable row level security;
alter table customers enable row level security;
alter table jobs enable row level security;
alter table invoices enable row level security;

create policy own_org on orgs to tenant_app
  using (id = current_setting('app.org_id', true));
create policy tenant_rows on memberships to tenant_app
  using (org_id = current_setting('app.org_id', true));
create policy tenant_members on users to tenant_app
  using (exists (select 1 from memberships m
                 where m.user_id = users.id and m.org_id = current_setting('app.org_id', true)));
create policy tenant_rows on customers to tenant_app
  using (org_id = current_setting('app.org_id', true));
create policy tenant_rows on jobs to tenant_app
  using (org_id = current_setting('app.org_id', true))
  with check (org_id = current_setting('app.org_id', true));
create policy tenant_rows on invoices to tenant_app
  using (org_id = current_setting('app.org_id', true));

-- The authorization server's records.

create table oauth_clients (
  client_id text primary key,
  client_name text not null,
  redirect_uris text[] not null,
  source text not null check (source in ('preregistered', 'dcr')),
  created_at timestamptz not null default now()
);

create table auth_sessions (                   -- a browser signed in to the consent screen
  id text primary key,                         -- sha-256 of the cookie value
  user_id text not null references users,
  csrf text not null,
  expires_at timestamptz not null
);

-- One user's consent for one client in one organization. Access tokens carry the grant id, so revoking a
-- grant (or the refresh token reuse that revokes it) stops its tokens at the next request.
create table grants (
  id text primary key,
  user_id text not null references users,
  org_id text not null references orgs,
  client_id text not null,
  client_name text not null,
  scopes text[] not null,
  resource text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_reason text
);

create table auth_codes (
  code_hash text primary key,
  grant_id text not null references grants,
  redirect_uri text not null,
  code_challenge text not null,
  expires_at timestamptz not null,
  used_at timestamptz
);

create table refresh_tokens (
  token_hash text primary key,
  grant_id text not null references grants,
  expires_at timestamptz not null,
  used_at timestamptz                          -- rotated; presenting it again revokes the grant
);

-- Every tool call, allowed or not, and every request refused for a token whose person is known.
create table audit_events (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  org_id text,
  user_id text,
  client_id text,
  grant_id text,
  tool text not null,
  args jsonb not null,
  outcome text not null check (outcome in ('ok', 'denied', 'invalid', 'confirm_requested', 'not_confirmed',
                                         'rate_limited', 'disabled', 'error')),
  reason text,
  rows_returned integer not null default 0,
  ms integer not null
);
create index audit_org_at on audit_events (org_id, at);

-- A created job's audit row is written in the job's own transaction, as tenant_app: append-only, and only
-- for the organization the transaction is set to. It can't read or change the log.
grant insert on audit_events to tenant_app;
alter table audit_events enable row level security;
create policy tenant_append on audit_events for insert to tenant_app
  with check (org_id = current_setting('app.org_id', true));
