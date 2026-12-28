alter table drafts add column if not exists owner text;

create index if not exists drafts_owner_idx on drafts (owner);
