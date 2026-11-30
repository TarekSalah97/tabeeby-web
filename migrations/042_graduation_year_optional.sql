-- Graduation year is optional (the 1950–2100 range check still applies when it is given).
alter table doctors alter column graduation_year drop not null;
