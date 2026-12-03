-- A doctor's fixed (printed) prescription forms: the list of medicines with their usual dose,
-- typed once, optionally with a photo of the paper form to compare. On each visit the doctor
-- ticks the medicines he wants; they become normal prescription lines.
create table rx_forms (
  id           uuid primary key default gen_random_uuid(),
  doctor_id    uuid not null references doctors(user_id),
  name         text not null check (char_length(name) between 1 and 80),
  photo_key    text unique,
  photo_mime   text check (photo_mime in ('image/jpeg', 'image/png')),
  removed_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check ((photo_key is null) = (photo_mime is null))
);
create unique index rx_forms_name_idx on rx_forms(doctor_id, lower(name)) where removed_at is null;
create index rx_forms_doctor_idx on rx_forms(doctor_id) where removed_at is null;

create table rx_form_items (
  id            uuid primary key default gen_random_uuid(),
  form_id       uuid not null references rx_forms(id) on delete cascade,
  position      integer not null,
  medicine      text not null check (char_length(medicine) between 1 and 160),
  form          text,
  dose          text check (char_length(dose) <= 60),
  frequency     text,
  timing        text,
  duration      text check (char_length(duration) <= 60),
  instructions  text check (char_length(instructions) <= 200),
  unique (form_id, position)
);
