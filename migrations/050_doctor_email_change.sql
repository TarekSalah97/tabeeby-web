-- Doctors add or change their email from the dashboard; the new address is saved only after a
-- code sent to it is entered.
alter table email_codes drop constraint email_codes_purpose_check;
alter table email_codes add constraint email_codes_purpose_check check (purpose in ('guest_booking', 'login', 'change_email'));
