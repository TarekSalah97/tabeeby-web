/**
 * Photos of a patient's history written on paper, kept in the doctor's patient file. For doctors
 * who choose "I write the history on paper" (doctors.paper_history), the latest sheet is shown
 * first when the file opens. Private to the doctor (and a secretary with patient-files access);
 * never shown to the patient. Only JPG/PNG, checked by content; all or none per upload.
 */
import crypto from 'node:crypto';
import type { Deps } from '../http/context.js';
import type { Queryable } from '../db/db.js';
import type { UploadedFile } from '../http/body.js';
import type { MessageKey } from '../i18n/index.js';
import { sniffDocumentType } from '../storage/files.js';
import { notFound } from '../http/errors.js';
import { audit } from './audit.js';
import { PHOTOS_PER_UPLOAD } from './visitPhotos.js';

/** Most history photos kept in one patient file. */
export const HISTORY_PHOTOS_PER_RECORD = 60;

export interface HistoryPhoto {
  id: string;
  created_at: Date;
}

export async function setPaperHistory(db: Queryable, doctorId: string, on: boolean, ip: string): Promise<void> {
  await db.query('update doctors set paper_history = $2, updated_at = now() where user_id = $1', [doctorId, on]);
  await audit(db, { actorId: doctorId, action: 'doctor.paper_history', entityType: 'doctor', entityId: doctorId, metadata: { on }, ip });
}

export async function addHistoryPhotos(deps: Deps, doctorId: string, actorId: string, recordId: string, files: UploadedFile[], ip: string): Promise<MessageKey | null> {
  const photos = files.filter((f) => f.field === 'photos' && f.data.length > 0);
  if (!photos.length) return 'vphoto.pickFirst';
  if (photos.length > PHOTOS_PER_UPLOAD) return 'vphoto.tooMany';
  const typed: { file: UploadedFile; mime: 'image/jpeg' | 'image/png'; ext: string }[] = [];
  for (const file of photos) {
    if (file.data.length > deps.cfg.MAX_UPLOAD_BYTES) return 'vphoto.tooLarge';
    const t = sniffDocumentType(file.data);
    if (!t || t.mime === 'application/pdf') return 'vphoto.invalid';
    typed.push({ file, mime: t.mime, ext: t.ext });
  }
  const keys: string[] = [];
  try {
    for (const p of typed) keys.push(await deps.storage.put(p.file.data, p.ext));
    const result = await deps.db.transaction(async (tx): Promise<MessageKey | null> => {
      const own = await tx.query('select 1 from patient_records where id = $1 and doctor_id = $2 for update', [recordId, doctorId]);
      if (!own.rows.length) throw notFound();
      const count = await tx.query<{ n: number }>('select count(*)::int as n from record_history_photos where record_id = $1 and removed_at is null', [recordId]);
      if ((count.rows[0]?.n ?? 0) + typed.length > HISTORY_PHOTOS_PER_RECORD) return 'hist.full';
      for (const [i, p] of typed.entries()) {
        await tx.query(
          `insert into record_history_photos (record_id, doctor_id, storage_key, mime_type, size_bytes, sha256) values ($1, $2, $3, $4, $5, $6)`,
          [recordId, doctorId, keys[i], p.mime, p.file.data.length, crypto.createHash('sha256').update(p.file.data).digest('hex')],
        );
      }
      await audit(tx, { actorId, action: 'record.history_photos_add', entityType: 'patient_record', entityId: recordId, metadata: { count: typed.length, doctorId }, ip });
      return null;
    });
    if (result) await Promise.all(keys.map((k) => deps.storage.remove(k).catch(() => undefined)));
    return result;
  } catch (e) {
    await Promise.all(keys.map((k) => deps.storage.remove(k).catch(() => undefined)));
    throw e;
  }
}

/** Newest first. */
export async function listHistoryPhotos(db: Queryable, doctorId: string, recordId: string): Promise<HistoryPhoto[]> {
  return (
    await db.query<HistoryPhoto>(
      'select id, created_at from record_history_photos where record_id = $1 and doctor_id = $2 and removed_at is null order by created_at desc',
      [recordId, doctorId],
    )
  ).rows;
}

export async function readHistoryPhoto(deps: Deps, doctorId: string, photoId: string): Promise<{ data: Buffer; mime: string }> {
  const { rows } = await deps.db.query<{ storage_key: string; mime_type: string }>(
    'select storage_key, mime_type from record_history_photos where id = $1 and doctor_id = $2 and removed_at is null',
    [photoId, doctorId],
  );
  if (!rows[0]) throw notFound();
  return { data: await deps.storage.get(rows[0].storage_key), mime: rows[0].mime_type };
}

/** Hides a photo from the file (kept for the record). Returns the patient file id. */
export async function removeHistoryPhoto(deps: Deps, doctorId: string, actorId: string, photoId: string, ip: string): Promise<string> {
  return deps.db.transaction(async (tx) => {
    const { rows } = await tx.query<{ record_id: string }>(
      'update record_history_photos set removed_at = now() where id = $1 and doctor_id = $2 and removed_at is null returning record_id',
      [photoId, doctorId],
    );
    if (!rows[0]) throw notFound();
    await audit(tx, { actorId, action: 'record.history_photo_remove', entityType: 'record_history_photo', entityId: photoId, metadata: { doctorId }, ip });
    return rows[0].record_id;
  });
}
