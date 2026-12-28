-- Unowned drafts stay stored but the app never treats them as public.
-- New writes always include a non-empty owner from the signed-in viewer.
create index if not exists drafts_owner_present_idx on drafts (owner) where owner is not null and owner <> '';
