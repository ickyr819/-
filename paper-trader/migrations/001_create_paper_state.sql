create table if not exists paper_state (
  id text primary key,
  payload text not null,
  updated_at timestamptz not null default now()
);
