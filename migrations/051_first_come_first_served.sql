-- First come, first served, per clinic: patients book a working period (e.g. Thursday 6–10 pm)
-- instead of a time, and are seen in the order they arrive. The doctor sets how many patients
-- can book each period on Tabeeby.
alter table clinics add column queue_mode boolean not null default false;
alter table clinics add column queue_max smallint check (queue_max between 1 and 300);
alter table clinics add constraint clinics_queue_max_required check (not queue_mode or queue_max is not null);

-- A period booking spans the whole period, so period bookings overlap each other by design.
alter table appointments add column queue boolean not null default false;
alter table appointments drop constraint appointments_no_overlap;
alter table appointments add constraint appointments_no_overlap exclude using gist (
  doctor_id with =,
  tstzrange(starts_at, ends_at, '[)') with &&
) where (status <> 'cancelled' and not queue);
-- Counting a period's bookings.
create index appointments_queue_period_idx on appointments(clinic_id, starts_at) where queue and status <> 'cancelled';
