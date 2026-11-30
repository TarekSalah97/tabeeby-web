/**
 * "Add to patient's record" for doctors who don't use the full clinic system (profile-only plan, or
 * patient files switched off). After a visit by a patient who booked through Tabeeby, the doctor
 * or their secretary can add a typed prescription, lab/scan requests, and/or photos of the paper.
 * They land in the patient's own health record, so the patient can send them to a pharmacy or lab,
 * get results back and medicine reminders (typed), or simply view them (photos).
 *
 * Under the hood this reuses the clinical-record tables: a minimal patient file is created for the
 * doctor and patient (from the account; no clinical notes), and one visit linked to the booking.
 */
import type { Deps } from '../http/context.js';
import type { Queryable } from '../db/db.js';
import type { UploadedFile } from '../http/body.js';
import type { MessageKey } from '../i18n/index.js';
import { notFound } from '../http/errors.js';
import { audit } from './audit.js';
import { validateRx, validateLab, addPrescription, addLabOrder, getVisit, type RxInput, type LabInput, type OrderProblem, type VisitDetail } from './records.js';
import { addVisitPhotos } from './visitPhotos.js';

/** How far back a visit can still get additions. */
export const QUICK_WINDOW_DAYS = 7;
const OPEN_STATUSES = ['arrived', 'in_consultation', 'completed'];

/** Can this doctor's clinic use quick additions (i.e. the full patient files are not in use)? */
export async function quickRecordAvailable(db: Queryable, doctorId: string): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `select (plan = 'profile' or not records_enabled) as ok from doctors where user_id = $1`,
    [doctorId],
  );
  return rows[0]?.ok === true;
}

export interface QuickVisit {
  appointment_id: string;
  starts_at: Date;
  status: string;
  patient_name: string;
  encounter_id: string | null;
  rx_count: number;
  lab_count: number;
  photo_count: number;
}

const QUICK_SELECT = `
  select a.id as appointment_id, a.starts_at, a.status, pu.full_name as patient_name, e.id as encounter_id,
         (select count(*)::int from prescriptions p where p.encounter_id = e.id and p.status = 'active') as rx_count,
         (select count(*)::int from lab_orders l where l.encounter_id = e.id and l.status = 'active') as lab_count,
         (select count(*)::int from encounter_photos f where f.encounter_id = e.id and f.removed_at is null and f.shared_with_patient) as photo_count
    from appointments a
    join users pu on pu.id = a.patient_id
    left join encounters e on e.appointment_id = a.id
   where a.doctor_id = $1 and a.patient_id is not null and a.status = any($2::text[])
     and a.starts_at > now() - make_interval(days => $3) and a.starts_at < now() + interval '1 day'`;

/** Recent visits by Tabeeby patients, newest first. */
export async function listQuickVisits(db: Queryable, doctorId: string): Promise<QuickVisit[]> {
  const { rows } = await db.query<QuickVisit>(`${QUICK_SELECT} order by a.starts_at desc limit 200`, [doctorId, OPEN_STATUSES, QUICK_WINDOW_DAYS]);
  return rows;
}

export interface QuickVisitDetail extends QuickVisit {
  visit: VisitDetail | null;
  photos: { id: string; created_at: Date }[];
}

/** One visit that can still get additions (404 if it isn't this doctor's, has no account, or is too old). */
export async function getQuickVisit(db: Queryable, doctorId: string, appointmentId: string): Promise<QuickVisitDetail> {
  const { rows } = await db.query<QuickVisit>(`${QUICK_SELECT} and a.id = $4`, [doctorId, OPEN_STATUSES, QUICK_WINDOW_DAYS, appointmentId]);
  const v = rows[0];
  if (!v) throw notFound();
  if (!v.encounter_id) return { ...v, visit: null, photos: [] };
  const [visit, photos] = await Promise.all([
    getVisit(db, doctorId, v.encounter_id),
    db.query<{ id: string; created_at: Date }>(
      `select id, created_at from encounter_photos where encounter_id = $1 and removed_at is null and shared_with_patient order by created_at`,
      [v.encounter_id],
    ),
  ]);
  return { ...v, visit, photos: photos.rows };
}

/** The visit for this booking, creating a minimal patient file and an empty visit the first time. */
async function ensureEncounter(deps: Deps, doctorId: string, actorId: string, appointmentId: string, ip: string): Promise<string> {
  return deps.db.transaction(async (tx) => {
    const appt = await tx.query<{ patient_id: string; clinic_id: string; starts_at: Date }>(
      `select patient_id, clinic_id, starts_at from appointments
        where id = $1 and doctor_id = $2 and patient_id is not null and status = any($3::text[])
          and starts_at > now() - make_interval(days => $4) and starts_at < now() + interval '1 day'
        for update`,
      [appointmentId, doctorId, OPEN_STATUSES, QUICK_WINDOW_DAYS],
    );
    const a = appt.rows[0];
    if (!a) throw notFound();
    const existing = await tx.query<{ id: string }>('select id from encounters where appointment_id = $1', [appointmentId]);
    if (existing.rows[0]) return existing.rows[0].id;
    // A minimal file from the patient's account: the patient booked this doctor through Tabeeby,
    // and everything added here goes into the patient's own health record, which they can see.
    await tx.query(
      `insert into patient_records (doctor_id, patient_user_id, full_name, phone_e164, consent_at)
       select $1, u.id, u.full_name, u.phone_e164, now() from users u where u.id = $2
       on conflict (doctor_id, patient_user_id) where patient_user_id is not null do nothing`,
      [doctorId, a.patient_id],
    );
    const rec = await tx.query<{ id: string }>('select id from patient_records where doctor_id = $1 and patient_user_id = $2', [doctorId, a.patient_id]);
    const { rows } = await tx.query<{ id: string }>(
      `insert into encounters (record_id, doctor_id, appointment_id, clinic_id, visit_at) values ($1, $2, $3, $4, $5) returning id`,
      [rec.rows[0]!.id, doctorId, appointmentId, a.clinic_id, a.starts_at],
    );
    await audit(tx, { actorId, action: 'quick_record.open', entityType: 'encounter', entityId: rows[0]!.id, metadata: { appointmentId, doctorId }, ip });
    return rows[0]!.id;
  });
}

export type QuickResult = { encounterId: string } | { problem: OrderProblem } | { error: MessageKey };

/**
 * Adds a typed prescription, lab/scan requests and/or photos of the paper to the patient's record.
 * Everything typed is checked before anything is saved; photos are checked before the typed parts
 * are saved, so a bad photo saves nothing.
 */
export async function addQuickRecord(
  deps: Deps,
  doctorId: string,
  actorId: string,
  appointmentId: string,
  input: { rx: RxInput; lab: LabInput; files: UploadedFile[] },
  ip: string,
): Promise<QuickResult> {
  const rx = validateRx(input.rx);
  if ('key' in rx) return { problem: rx };
  const lab = validateLab(input.lab);
  if ('key' in lab) return { problem: lab };
  const hasPhotos = input.files.some((f) => f.field === 'photos' && f.data.length > 0);
  if (!rx.lines.length && !lab.items.length && !hasPhotos) return { error: 'quick.err.empty' };

  const encounterId = await ensureEncounter(deps, doctorId, actorId, appointmentId, ip);
  if (hasPhotos) {
    const err = await addVisitPhotos(deps, doctorId, encounterId, input.files, ip, { sharedWithPatient: true });
    if (err) return { error: err };
  }
  if (rx.lines.length) {
    const p = await addPrescription(deps, doctorId, encounterId, input.rx, ip);
    if (p) return { problem: p };
  }
  if (lab.items.length) {
    const p = await addLabOrder(deps, doctorId, encounterId, input.lab, ip);
    if (p) return { problem: p };
  }
  await audit(deps.db, {
    actorId, action: 'quick_record.add', entityType: 'encounter', entityId: encounterId,
    metadata: { doctorId, rx: rx.lines.length, lab: lab.items.length, photos: hasPhotos }, ip,
  });
  return { encounterId };
}

/** A photo the doctor shared into this patient's record (only that patient can open it). */
export async function readSharedPhotoForPatient(deps: Deps, patientId: string, photoId: string): Promise<{ data: Buffer; mime: string }> {
  const { rows } = await deps.db.query<{ storage_key: string; mime_type: string }>(
    `select f.storage_key, f.mime_type from encounter_photos f
       join encounters e on e.id = f.encounter_id join patient_records r on r.id = e.record_id
      where f.id = $1 and f.removed_at is null and f.shared_with_patient and r.patient_user_id = $2`,
    [photoId, patientId],
  );
  if (!rows[0]) throw notFound();
  return { data: await deps.storage.get(rows[0].storage_key), mime: rows[0].mime_type };
}
