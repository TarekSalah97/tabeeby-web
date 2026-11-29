-- Each doctor chooses: 'profile' (public profile and online booking; a secretary keeps the live
-- queue moving) or 'clinic' (the full clinic management system).
-- This reuses the original, never-used subscription column doctors.plan ('basic' | 'professional' |
-- 'clinic'). Every existing doctor becomes 'clinic', which is exactly how they work today.
alter table doctors drop constraint if exists doctors_plan_check;
update doctors set plan = 'clinic' where plan <> 'clinic';
alter table doctors alter column plan set default 'clinic';
alter table doctors add constraint doctors_plan_check check (plan in ('profile', 'clinic'));
