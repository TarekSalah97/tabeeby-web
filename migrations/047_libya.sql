-- Libya: clinics and places can now be in Tripoli or Benghazi too.
-- Each doctor and each pharmacy / lab / scan centre belongs to one country, which sets the clock
-- (Libya does not change its clocks in summer, Egypt does) and the currency of its prices.

alter table governorates add column country_code char(2) not null default 'EG' check (country_code in ('EG', 'LY'));

insert into governorates (slug, name_en, name_ar, is_active, sort, country_code) values
  ('tripoli', 'Tripoli', 'طرابلس', true, 200, 'LY'),
  ('benghazi', 'Benghazi', 'بنغازي', true, 201, 'LY');

insert into districts (governorate_id, slug, name_en, name_ar)
select (select id from governorates where slug = 'tripoli'), v.slug, v.name_en, v.name_ar from (values
  ('souq-al-jumaa', 'Souq Al Jumaa', 'سوق الجمعة'),
  ('tajoura', 'Tajoura', 'تاجوراء'),
  ('hay-al-andalus', 'Hay Al Andalus', 'حي الأندلس'),
  ('ben-ashour', 'Ben Ashour', 'بن عاشور'),
  ('abu-salim', 'Abu Salim', 'أبو سليم'),
  ('ain-zara', 'Ain Zara', 'عين زارة'),
  ('janzour', 'Janzour', 'جنزور'),
  ('gargaresh', 'Gargaresh', 'قرقارش'),
  ('al-dahra', 'Al Dahra', 'الظهرة'),
  ('zawiyat-al-dahmani', 'Zawiyat Al Dahmani', 'زاوية الدهماني'),
  ('al-nofliyen', 'Al Nofliyen', 'النوفليين'),
  ('fashloum', 'Fashloum', 'فشلوم'),
  ('tripoli-city-centre', 'City Centre (Tripoli)', 'وسط البلد (طرابلس)'),
  ('al-siyahiya', 'Al Siyahiya', 'السياحية'),
  ('ghut-al-shaal', 'Ghut Al Shaal', 'غوط الشعال'),
  ('al-hadba', 'Al Hadba', 'الهضبة'),
  ('salahuddin-tripoli', 'Salahuddin', 'صلاح الدين'),
  ('airport-road-tripoli', 'Airport Road', 'طريق المطار'),
  ('al-sarraj', 'Al Sarraj', 'السراج'),
  ('qasr-ben-ghashir', 'Qasr Ben Ghashir', 'قصر بن غشير')
) as v(slug, name_en, name_ar);

insert into districts (governorate_id, slug, name_en, name_ar)
select (select id from governorates where slug = 'benghazi'), v.slug, v.name_en, v.name_ar from (values
  ('benghazi-city-centre', 'City Centre (Benghazi)', 'وسط البلاد (بنغازي)'),
  ('al-fuwayhat', 'Al Fuwayhat', 'الفويهات'),
  ('al-hadaiq', 'Al Hadaiq', 'الحدائق'),
  ('al-keish', 'Al Keish', 'الكيش'),
  ('al-sabri', 'Al Sabri', 'الصابري'),
  ('al-salmani', 'Al Salmani', 'السلماني'),
  ('al-laithi', 'Al Laithi', 'الليثي'),
  ('al-hawari', 'Al Hawari', 'الهواري'),
  ('garyounis', 'Garyounis', 'قاريونس'),
  ('sidi-hussein', 'Sidi Hussein', 'سيدي حسين'),
  ('al-berka', 'Al Berka', 'البركة'),
  ('al-majouri', 'Al Majouri', 'الماجوري'),
  ('bouatni', 'Bouatni', 'بوعطني'),
  ('ganfouda', 'Ganfouda', 'قنفودة'),
  ('sidi-khalifa', 'Sidi Khalifa', 'سيدي خليفة'),
  ('al-kwayfiya', 'Al Kwayfiya', 'الكويفية'),
  ('dubai-street-benghazi', 'Dubai Street', 'شارع دبي')
) as v(slug, name_en, name_ar);

alter table doctors add column country_code char(2) not null default 'EG' check (country_code in ('EG', 'LY'));
alter table facilities add column country_code char(2) not null default 'EG' check (country_code in ('EG', 'LY'));

-- Phone numbers: Libyan (+218) numbers next to Egyptian ones.
alter table users drop constraint users_phone_e164_check;
alter table users add constraint users_phone_e164_check
  check (phone_e164 ~ '^(\+201[0125][0-9]{8}|\+2189[1-6][0-9]{7})$' or (status = 'removed' and phone_e164 like 'removed:%'));
alter table patient_records drop constraint patient_records_phone_e164_check;
alter table patient_records add constraint patient_records_phone_e164_check check (phone_e164 ~ '^(\+201[0125][0-9]{8}|\+2189[1-6][0-9]{7})$');

alter table clinics drop constraint clinics_phone_e164_check;
alter table clinics add constraint clinics_phone_e164_check check (phone_e164 ~ '^\+(20[0-9]{8,10}|218[2-9][0-9]{7,8})$');
alter table appointments drop constraint appointments_walk_in_phone_check;
alter table appointments add constraint appointments_walk_in_phone_check check (walk_in_phone ~ '^\+(20[0-9]{8,10}|218[2-9][0-9]{7,8})$');
alter table facilities drop constraint facilities_phone_e164_check;
alter table facilities add constraint facilities_phone_e164_check check (phone_e164 ~ '^\+(20[0-9]{8,10}|218[2-9][0-9]{7,8})$');
alter table facilities drop constraint facilities_whatsapp_e164_check;
alter table facilities add constraint facilities_whatsapp_e164_check check (whatsapp_e164 ~ '^\+(20[0-9]{8,10}|218[2-9][0-9]{7,8})$');
alter table facility_branches drop constraint facility_branches_phone_e164_check;
alter table facility_branches add constraint facility_branches_phone_e164_check check (phone_e164 ~ '^\+(20[0-9]{8,10}|218[2-9][0-9]{7,8})$');
alter table clinics drop constraint clinics_extra_phones_check;
alter table clinics add constraint clinics_extra_phones_check
  check (cardinality(extra_phones) <= 9 and array_to_string(extra_phones, ',') ~ '^(\+(20[0-9]{8,10}|218[2-9][0-9]{7,8})(,\+(20[0-9]{8,10}|218[2-9][0-9]{7,8}))*)?$');
alter table facilities drop constraint facilities_extra_phones_check;
alter table facilities add constraint facilities_extra_phones_check
  check (cardinality(extra_phones) <= 9 and array_to_string(extra_phones, ',') ~ '^(\+(20[0-9]{8,10}|218[2-9][0-9]{7,8})(,\+(20[0-9]{8,10}|218[2-9][0-9]{7,8}))*)?$');
alter table facility_branches drop constraint facility_branches_extra_phones_check;
alter table facility_branches add constraint facility_branches_extra_phones_check
  check (cardinality(extra_phones) <= 9 and array_to_string(extra_phones, ',') ~ '^(\+(20[0-9]{8,10}|218[2-9][0-9]{7,8})(,\+(20[0-9]{8,10}|218[2-9][0-9]{7,8}))*)?$');
alter table patient_records drop constraint patient_records_extra_phones_check;
alter table patient_records add constraint patient_records_extra_phones_check
  check (cardinality(extra_phones) <= 9 and array_to_string(extra_phones, ',') ~ '^(\+(20[0-9]{8,10}|218[2-9][0-9]{7,8})(,\+(20[0-9]{8,10}|218[2-9][0-9]{7,8}))*)?$');
