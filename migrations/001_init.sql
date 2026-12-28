create table if not exists app_settings (
  key text primary key,
  value text not null
);

create table if not exists drafts (
  id text primary key,
  updated_at text not null,
  body jsonb not null
);

create table if not exists draft_photos (
  draft_id text not null,
  photo_id text not null,
  content_type text,
  bytes bytea not null,
  primary key (draft_id, photo_id)
);

create table if not exists oauth_session (
  id integer primary key,
  body jsonb not null
);
