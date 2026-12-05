-- A doctor can list a position (e.g. "Consultant cardiologist") without naming the workplace.
alter table doctor_positions alter column workplace drop not null;
alter table doctor_positions drop constraint doctor_positions_workplace_check;
alter table doctor_positions add constraint doctor_positions_workplace_check check (workplace is null or char_length(workplace) between 1 and 160);
