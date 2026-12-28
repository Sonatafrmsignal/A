create table if not exists user_app_settings (
  owner text not null,
  key text not null,
  value text not null,
  primary key (owner, key)
);

create table if not exists user_oauth_session (
  owner text primary key,
  body jsonb not null
);

create index if not exists user_app_settings_owner_idx on user_app_settings (owner);
