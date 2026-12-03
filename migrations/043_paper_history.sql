-- Doctors who write the patient's history on paper can keep photos of it in the patient file.
-- With paper_history on, the latest sheet opens first when the doctor opens a patient's file.
alter table doctors add column paper_history boolean not null default false;

create table record_history_photos (
  id           uuid primary key default gen_random_uuid(),
  record_id    uuid not null,
  doctor_id    uuid not null,
  storage_key  text not null unique,
  mime_type    text not null check (mime_type in ('image/jpeg', 'image/png')),
  size_bytes   integer not null check (size_bytes > 0),
  sha256       text not null,
  removed_at   timestamptz,
  created_at   timestamptz not null default now(),
  foreign key (record_id, doctor_id) references patient_records(id, doctor_id)
);
create index record_history_photos_record_idx on record_history_photos(record_id, created_at desc) where removed_at is null;
