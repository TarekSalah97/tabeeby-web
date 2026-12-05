-- Doctors can add the exact location of each clinic: a share link from any common map app
-- (checked by the app against a list of map sites), used by the "Directions" buttons.
alter table clinics add column maps_url text check (maps_url is null or (char_length(maps_url) <= 500 and maps_url like 'https://%'));
