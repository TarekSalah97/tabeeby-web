-- Doctors (and their secretaries) hear about bookings made on Tabeeby:
--   * a phone notification for each new online booking or patient cancellation;
--   * a morning email with the number of visits that day (no patient names).

-- Phone notifications waiting to be sent. Queued in the same transaction as the booking,
-- sent by the background worker, deleted after two days.
create table push_outbox (
  id          bigserial primary key,
  user_id     uuid not null references users(id) on delete cascade,
  payload     jsonb not null,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz
);
create index push_outbox_pending_idx on push_outbox (created_at) where sent_at is null;

-- On by default; the doctor can turn it off.
alter table doctors add column daily_email boolean not null default true;

-- One morning email per doctor per day (the primary key makes it exactly-once across workers).
create table doctor_daily_emails (
  doctor_id  uuid not null references doctors(user_id) on delete cascade,
  day        date not null,
  sent_at    timestamptz not null default now(),
  primary key (doctor_id, day)
);
