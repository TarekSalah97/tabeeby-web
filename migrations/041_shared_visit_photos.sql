-- Photos of a paper prescription / request that a doctor (without the full clinic system) adds to
-- a Tabeeby patient's record are shown to that patient in their health record.
alter table encounter_photos add column shared_with_patient boolean not null default false;
