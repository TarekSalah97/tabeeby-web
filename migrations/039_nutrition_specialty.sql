-- Nutrition (clinical nutrition) as its own specialty, with subspecialties and everyday search words.
-- The older "nutrition" subspecialties under internal medicine and pediatrics stay as they are, so
-- doctors already listed there keep their pages and search results.

insert into specialties (slug, kind, name_en, name_ar, sort)
values ('nutrition', 'medical', 'Nutrition', 'التغذية العلاجية', 130)
on conflict (slug) do nothing;

insert into subspecialties (specialty_id, slug, name_en, name_ar)
select s.id, x.slug, x.name_en, x.name_ar
from specialties s, (values
  ('clinical-nutrition', 'Clinical nutrition', 'التغذية العلاجية'),
  ('weight-loss', 'Weight loss and obesity', 'السمنة وإنقاص الوزن'),
  ('weight-gain', 'Healthy weight gain', 'زيادة الوزن الصحية'),
  ('diabetes-nutrition', 'Nutrition for diabetes', 'تغذية مرضى السكر'),
  ('therapeutic-diets', 'Diets for kidney, liver and heart conditions', 'أنظمة غذائية لأمراض الكلى والكبد والقلب'),
  ('pregnancy-nutrition', 'Pregnancy and breastfeeding nutrition', 'تغذية الحامل والمرضعة'),
  ('child-nutrition', 'Child nutrition', 'تغذية الأطفال'),
  ('sports-nutrition', 'Sports nutrition', 'تغذية الرياضيين')
) as x(slug, name_en, name_ar)
where s.slug = 'nutrition'
on conflict (specialty_id, slug) do nothing;

-- Everyday search words (added only if not already there).
insert into condition_keywords (term_en, term_ar, specialty_id, subspecialty_id)
select k.term_en, k.term_ar, s.id, x.id
from (values
  ('nutritionist', 'دكتور تغذية', null),
  ('dietitian', 'أخصائي تغذية', null),
  ('diet', 'رجيم', 'weight-loss'),
  ('slimming', 'تخسيس', 'weight-loss'),
  ('weight gain', 'زيادة الوزن', 'weight-gain'),
  ('diabetic diet', 'رجيم السكر', 'diabetes-nutrition'),
  ('sports nutrition', 'تغذية رياضية', 'sports-nutrition')
) as k(term_en, term_ar, sub)
join specialties s on s.slug = 'nutrition'
left join subspecialties x on x.specialty_id = s.id and x.slug = k.sub
where not exists (select 1 from condition_keywords c where lower(c.term_en) = lower(k.term_en) or c.term_ar = k.term_ar);
