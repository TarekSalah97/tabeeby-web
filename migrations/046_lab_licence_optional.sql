-- Labs are no longer asked for a licence number; pharmacies and scan centres still are (the app checks that).
alter table facilities alter column licence_number drop not null;
alter table facilities drop constraint facilities_licence_number_check;
alter table facilities add constraint facilities_licence_number_check check (licence_number is null or char_length(licence_number) between 1 and 40);
