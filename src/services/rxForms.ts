/**
 * A doctor's fixed prescription forms (the printed list of medicines he ticks from). Typed once,
 * with an optional photo of the paper form to compare against. When writing a prescription the
 * doctor ticks medicines from his forms; the ticked ones become normal prescription lines (so the
 * printed sheet, the patient's app and pharmacies all work as usual).
 */
import type { Deps } from '../http/context.js';
import type { Queryable } from '../db/db.js';
import type { UploadedFile } from '../http/body.js';
import type { MessageKey } from '../i18n/index.js';
import { sniffDocumentType } from '../storage/files.js';
import { notFound } from '../http/errors.js';
import { audit } from './audit.js';
import { validateRx, type RxLineInput, type RxLine } from './records.js';

export const MAX_FORM_ITEMS = 60;
export const MAX_FORMS = 20;

export interface RxFormItem extends RxLine {
  id: string;
}
export interface RxForm {
  id: string;
  name: string;
  has_photo: boolean;
  items: RxFormItem[];
}

export async function listRxForms(db: Queryable, doctorId: string): Promise<RxForm[]> {
  const forms = await db.query<{ id: string; name: string; has_photo: boolean }>(
    `select id, name, photo_key is not null as has_photo from rx_forms where doctor_id = $1 and removed_at is null order by lower(name)`,
    [doctorId],
  );
  if (!forms.rows.length) return [];
  const items = await db.query<RxFormItem & { form_id: string }>(
    `select id, form_id, medicine, form, dose, frequency, timing, duration, instructions
       from rx_form_items where form_id = any($1::uuid[]) order by position`,
    [forms.rows.map((f) => f.id)],
  );
  return forms.rows.map((f) => ({ ...f, items: items.rows.filter((i) => i.form_id === f.id).map(({ form_id: _f, ...i }) => i) }));
}

export async function getRxForm(db: Queryable, doctorId: string, id: string): Promise<RxForm> {
  const form = (await listRxForms(db, doctorId)).find((f) => f.id === id);
  if (!form) throw notFound();
  return form;
}

export type RxFormSave = { id: string } | { errors: Record<string, MessageKey>; line?: number };

/** Creates or replaces a form: its name, medicines (in order) and, if given, a new photo. */
export async function saveRxForm(
  deps: Deps,
  doctorId: string,
  input: { id?: string; name: string; lines: RxLineInput[]; photo?: UploadedFile; removePhoto?: boolean },
  ip: string,
): Promise<RxFormSave> {
  const name = input.name.trim().replace(/\s+/g, ' ');
  if (!name || name.length > 80) return { errors: { name: 'rxf.err.name' } };
  const rx = validateRx({ lines: input.lines, notes: '' }, MAX_FORM_ITEMS);
  if ('key' in rx) return { errors: { lines: rx.key }, ...('line' in rx && rx.line ? { line: rx.line } : {}) };
  if (!rx.lines.length) return { errors: { lines: 'rxf.err.empty' } };
  let photo: { key: string; mime: string } | null = null;
  if (input.photo && input.photo.data.length) {
    if (input.photo.data.length > deps.cfg.MAX_UPLOAD_BYTES) return { errors: { photo: 'vphoto.tooLarge' } };
    const t = sniffDocumentType(input.photo.data);
    if (!t || t.mime === 'application/pdf') return { errors: { photo: 'vphoto.invalid' } };
    photo = { key: await deps.storage.put(input.photo.data, t.ext), mime: t.mime };
  }
  try {
    const out = await deps.db.transaction(async (tx): Promise<RxFormSave & { oldKey?: string | null }> => {
      // Serialise this doctor's form saves (name uniqueness and the form count).
      await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`rx-forms:${doctorId}`]);
      const clash = await tx.query('select 1 from rx_forms where doctor_id = $1 and lower(name) = lower($2) and removed_at is null and id is distinct from $3', [doctorId, name, input.id ?? null]);
      if (clash.rows.length) return { errors: { name: 'rxf.err.nameTaken' } };
      let id = input.id;
      let oldKey: string | null = null;
      if (id) {
        const cur = await tx.query<{ photo_key: string | null }>('select photo_key from rx_forms where id = $1 and doctor_id = $2 and removed_at is null for update', [id, doctorId]);
        if (!cur.rows[0]) throw notFound();
        oldKey = cur.rows[0].photo_key;
        const keepPhoto = !photo && !input.removePhoto;
        await tx.query(
          `update rx_forms set name = $3, photo_key = case when $4 then photo_key else $5 end, photo_mime = case when $4 then photo_mime else $6 end, updated_at = now()
            where id = $1 and doctor_id = $2`,
          [id, doctorId, name, keepPhoto, photo?.key ?? null, photo?.mime ?? null],
        );
        if (keepPhoto) oldKey = null;
        await tx.query('delete from rx_form_items where form_id = $1', [id]);
      } else {
        const n = await tx.query<{ n: number }>('select count(*)::int as n from rx_forms where doctor_id = $1 and removed_at is null', [doctorId]);
        if ((n.rows[0]?.n ?? 0) >= MAX_FORMS) return { errors: { name: 'rxf.err.tooManyForms' } };
        const ins = await tx.query<{ id: string }>('insert into rx_forms (doctor_id, name, photo_key, photo_mime) values ($1, $2, $3, $4) returning id', [doctorId, name, photo?.key ?? null, photo?.mime ?? null]);
        id = ins.rows[0]!.id;
      }
      for (const [i, l] of rx.lines.entries()) {
        await tx.query(
          `insert into rx_form_items (form_id, position, medicine, form, dose, frequency, timing, duration, instructions) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [id, i, l.medicine, l.form, l.dose, l.frequency, l.timing, l.duration, l.instructions],
        );
      }
      await audit(tx, { actorId: doctorId, action: input.id ? 'rx_form.update' : 'rx_form.create', entityType: 'rx_form', entityId: id, metadata: { items: rx.lines.length }, ip });
      return { id: id!, oldKey };
    });
    if ('errors' in out) {
      if (photo) await deps.storage.remove(photo.key).catch(() => undefined);
      return out;
    }
    if (out.oldKey) await deps.storage.remove(out.oldKey).catch(() => undefined);
    return { id: out.id };
  } catch (e) {
    if (photo) await deps.storage.remove(photo.key).catch(() => undefined);
    throw e;
  }
}

export async function removeRxForm(db: Queryable, doctorId: string, id: string, ip: string): Promise<void> {
  const r = await db.query('update rx_forms set removed_at = now() where id = $1 and doctor_id = $2 and removed_at is null', [id, doctorId]);
  if (!r.rowCount) throw notFound();
  await audit(db, { actorId: doctorId, action: 'rx_form.remove', entityType: 'rx_form', entityId: id, ip });
}

export async function readRxFormPhoto(deps: Deps, doctorId: string, id: string): Promise<{ data: Buffer; mime: string }> {
  const { rows } = await deps.db.query<{ photo_key: string | null; photo_mime: string | null }>(
    'select photo_key, photo_mime from rx_forms where id = $1 and doctor_id = $2 and removed_at is null', [id, doctorId]);
  if (!rows[0]?.photo_key) throw notFound();
  return { data: await deps.storage.get(rows[0].photo_key), mime: rows[0].photo_mime! };
}

/** The ticked medicines (only this doctor's), as form lines, in the order they appear on the forms. */
export async function tickedFormLines(db: Queryable, doctorId: string, itemIds: string[]): Promise<RxLineInput[]> {
  const ids = [...new Set(itemIds.filter((x) => /^[0-9a-f-]{36}$/i.test(x)))].slice(0, MAX_FORM_ITEMS * 2);
  if (!ids.length) return [];
  const { rows } = await db.query<RxLine>(
    `select i.medicine, i.form, i.dose, i.frequency, i.timing, i.duration, i.instructions
       from rx_form_items i join rx_forms f on f.id = i.form_id
      where i.id = any($1::uuid[]) and f.doctor_id = $2 and f.removed_at is null
      order by lower(f.name), i.position`,
    [ids, doctorId],
  );
  return rows.map((l) => ({
    medicine: l.medicine, form: l.form ?? '', dose: l.dose ?? '', frequency: l.frequency ?? '',
    timing: l.timing ?? '', duration: l.duration ?? '', instructions: l.instructions ?? '',
  }));
}
