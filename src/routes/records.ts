import { addVisitPhotos, checkVisitPhotos, listVisitPhotos, readVisitPhoto, removeVisitPhoto } from '../services/visitPhotos.js';
import { applyDocumentHeaders } from '../http/security.js';
import type { Router } from '../http/router.js';
import type { Ctx } from '../http/context.js';
import { href, requireUser } from '../http/context.js';
import { sendHtml, sendJson, redirect } from '../http/respond.js';
import { hitRateLimit } from '../auth/rateLimit.js';
import { assist } from '../services/demoAssistant.js';
import { doctorOrderResults, doctorResults, countResultsToReview, reviewResults } from '../services/orderResults.js';
import { deleteLabSet } from '../services/labSets.js';
import { resultsPage, labSetsPage } from '../views/pages/results.js';
import { expandLabSets, listLabSets, saveLabSet } from '../services/labSets.js';
import { checkLinkCode, confirmLinkCode } from '../services/accountLink.js';
import { fieldAll } from '../http/body.js';
import { notFound, tooManyRequests } from '../http/errors.js';
import { isUuid } from '../http/router.js';
import type { SessionUser } from '../auth/sessions.js';
import { getOwnDoctor, type OwnDoctor } from '../services/doctors.js';
import { getReference } from '../services/reference.js';
import {
  listRecords, getRecord, createRecord, updateRecord, linkRecord, fileForAppointment, auditRecordView, listVisits, getVisit,
  createVisit, updateVisitNotes, addPrescription, addLabOrder, voidOrder, getPrescriptionForPrint, getLabOrderForPrint, getVisitForPrint,
  listDoctorMedicines, type RecordInput, type RxInput, type LabInput, type VisitNotesInput,
} from '../services/records.js';
import {
  patientsListPage, newRecordPage, editRecordPage, recordPage, recordValuesFrom, newVisitPage, visitPage,
  prescriptionPrintPage, labOrderPrintPage, visitPrintPage, quickListPage, quickAddPage, rxFormsListPage, rxFormEditPage, type RxFormValues, type LabFormValues,
} from '../views/pages/records.js';
import { requireDoctor, type DoctorArea } from './dashboard.js';
import { formValue, noticeFrom, errorFrom, uuidParam } from './helpers.js';
import { patientGatePage } from '../views/pages/auth.js';
import type { MessageKey } from '../i18n/index.js';
import { quickRecordAvailable, listQuickVisits, getQuickVisit, addQuickRecord } from '../services/quickRecord.js';
import { addHistoryPhotos, listHistoryPhotos, readHistoryPhoto, removeHistoryPhoto } from '../services/historyPhotos.js';
import { listRxForms, getRxForm, saveRxForm, removeRxForm, readRxFormPhoto, tickedFormLines } from '../services/rxForms.js';

/** A signed-in doctor whose clinical records are switched on. Everyone else gets "not found". */
async function recordsDoctor(ctx: Ctx, area: DoctorArea = 'doctor'): Promise<{ user: SessionUser; doctor: OwnDoctor } | null> {
  const user = requireDoctor(ctx, area);
  if (!user) return null;
  const doctor = await getOwnDoctor(ctx.deps.db, user.id);
  if (!doctor.records_enabled) throw notFound();
  return { user, doctor };
}

const RECORD_FIELDS = ['fullName', 'phone', 'dateOfBirth', 'sex', 'occupation', 'maritalStatus', 'habitsNote', 'allergies',
  'chronicConditions', 'pastHistory', 'currentMedications', 'familyHistory', 'consent'] as const;

function recordForm(ctx: Ctx): { input: RecordInput; values: Record<string, string>; habits: string[] } {
  const values = Object.fromEntries(RECORD_FIELDS.map((k) => [k, formValue(ctx, k)]));
  const habits = fieldAll(ctx.form, 'habits');
  const input: RecordInput = {
    fullName: values['fullName']!, phone: values['phone']!, dateOfBirth: values['dateOfBirth']!, sex: values['sex']!,
    occupation: values['occupation']!, maritalStatus: values['maritalStatus']!, habits, habitsNote: values['habitsNote']!,
    allergies: values['allergies']!, chronicConditions: values['chronicConditions']!, pastHistory: values['pastHistory']!,
    currentMedications: values['currentMedications']!, familyHistory: values['familyHistory']!,
  };
  return { input, values, habits };
}

/** Medicine lines arrive as parallel lists (rx_medicine[i], rx_dose[i], …). */
function rxForm(ctx: Ctx): RxInput & RxFormValues {
  const col = (name: string) => ctx.form[name] ?? [];
  const cols = { medicine: col('rx_medicine'), form: col('rx_form'), dose: col('rx_dose'), frequency: col('rx_frequency'), timing: col('rx_timing'), duration: col('rx_duration'), instructions: col('rx_instructions') };
  const n = Math.min(40, Math.max(...Object.values(cols).map((c) => c.length), 0));
  const lines = Array.from({ length: n }, (_, i) => ({
    medicine: cols.medicine[i] ?? '', form: cols.form[i] ?? '', dose: cols.dose[i] ?? '', frequency: cols.frequency[i] ?? '',
    timing: cols.timing[i] ?? '', duration: cols.duration[i] ?? '', instructions: cols.instructions[i] ?? '',
  }));
  return { lines, notes: formValue(ctx, 'rx_notes') };
}

/** The prescription part of a form plus any medicines ticked on the doctor's fixed forms (added first). */
async function rxFormWithTicks(ctx: Ctx, doctorId: string): Promise<RxInput & RxFormValues> {
  const base = rxForm(ctx);
  const ticked = await tickedFormLines(ctx.deps.db, doctorId, fieldAll(ctx.form, 'rxform_item'));
  if (!ticked.length) return base;
  const typed = new Set(base.lines.map((l) => l.medicine.trim().toLowerCase()).filter(Boolean));
  return { ...base, lines: [...ticked.filter((l) => !typed.has(l.medicine.toLowerCase())), ...base.lines] };
}

/** The lab part of a form: ticked tests, typed tests, plus any ticked quick sets (expanded here). */
async function labForm(ctx: Ctx, doctorId: string): Promise<LabInput & LabFormValues> {
  const sets = await expandLabSets(ctx.deps.db, doctorId, fieldAll(ctx.form, 'lab_set'));
  const typed = formValue(ctx, 'lab_other');
  const known = new Set(typed.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter(Boolean));
  const extra = sets.names.filter((n) => !known.has(n.toLowerCase()));
  return {
    codes: [...new Set([...fieldAll(ctx.form, 'lab_code'), ...sets.codes])],
    other: [typed.trim(), ...extra].filter(Boolean).join('\n'),
    notes: formValue(ctx, 'lab_notes'),
    saveAs: formValue(ctx, 'lab_save_as'),
  };
}

/** After an order was issued: keep its tests as a quick set if the doctor gave it a name. */
async function saveSetIfAsked(ctx: Ctx, doctorId: string, lab: LabInput & LabFormValues): Promise<MessageKey | null> {
  const name = (lab.saveAs ?? '').trim();
  if (!name) return null;
  const problem = await saveLabSet(ctx.deps, doctorId, { name, codes: lab.codes, otherNames: lab.other.split(/\r?\n/) }, ctx.ip);
  return problem ? 'labset.err.afterOrder' : null;
}

function notesForm(ctx: Ctx): VisitNotesInput {
  return { complaint: formValue(ctx, 'complaint'), history: formValue(ctx, 'history'), examination: formValue(ctx, 'examination'), diagnosis: formValue(ctx, 'diagnosis'), plan: formValue(ctx, 'plan') };
}

function optionalUuid(v: string | null | undefined): string | null {
  if (!v) return null;
  if (!isUuid(v)) throw notFound();
  return v;
}

async function renderVisit(ctx: Ctx, d: { user: SessionUser; doctor: OwnDoctor }, encounterId: string, extra: Partial<Parameters<typeof visitPage>[4]> = {}, status = 200): Promise<void> {
  const db = ctx.deps.db;
  const visit = await getVisit(db, d.user.id, encounterId);
  const [record, medicines, orderResults, photos, labSets] = await Promise.all([
    getRecord(db, d.user.id, visit.record_id),
    listDoctorMedicines(db, d.user.id),
    doctorOrderResults(db, d.user.id, visit.labOrders.map((l) => l.id)),
    listVisitPhotos(db, d.user.id, encounterId),
    listLabSets(db, d.user.id),
  ]);
  const notice = noticeFrom(ctx);
  sendHtml(ctx, status, visitPage(ctx, d.doctor, record, visit, { medicines, orderResults, photos, labSets, notice: notice ? { kind: 'success', key: notice } : undefined, error: errorFrom(ctx), ...extra }));
}

/** Whole years between a YYYY-MM-DD birth date and now. */
function ageYears(dob: string | null, now: Date): number | null {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
  const [y, m, d] = dob.split('-').map(Number) as [number, number, number];
  let age = now.getUTCFullYear() - y;
  if (now.getUTCMonth() + 1 < m || (now.getUTCMonth() + 1 === m && now.getUTCDate() < d)) age--;
  return age >= 0 && age < 130 ? age : null;
}

const ASSIST_FIELD_MAX = 4000;
const ASSIST_PER_HOUR = 60;

export function recordsRoutes(r: Router): void {
  // ---- DEMO ONLY: the fictional "Tabeeby AI" diagnosis helper. Does not exist on the live site.
  // The notes are read for this one request and never stored or logged.
  r.post('/dashboard/ai-assist', async (ctx) => {
    if (!ctx.deps.cfg.DEMO_MODE) throw notFound();
    const own = await recordsDoctor(ctx);
    if (!own) return;
    if (!(await hitRateLimit(ctx.deps.db, `ai-assist:${own.user.id}`, ASSIST_PER_HOUR, 3600))) throw tooManyRequests();
    const recordId = formValue(ctx, 'record');
    if (!isUuid(recordId)) throw notFound();
    const record = await getRecord(ctx.deps.db, own.user.id, recordId); // scoped to this doctor's own patients
    const field = (name: string) => formValue(ctx, name).slice(0, ASSIST_FIELD_MAX);
    sendJson(ctx, 200, assist({
      complaint: field('complaint'),
      history: field('history'),
      examination: field('examination'),
      patient: {
        ageYears: ageYears(record.date_of_birth, ctx.deps.now()),
        sex: record.sex,
        allergies: record.allergies,
        habits: record.habits,
        chronic: record.chronic_conditions,
        medications: record.current_medications,
      },
    }));
  });

  // ---- doctor: patient files
  r.get('/dashboard/patients', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const q = ctx.query.get('q') ?? '';
    const notice = noticeFrom(ctx);
    sendHtml(ctx, 200, patientsListPage(ctx, d.doctor, await listRecords(ctx.deps.db, d.user.id, q), q, notice ? { kind: 'success', key: notice } : undefined));
  });

  r.get('/dashboard/patients/new', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    sendHtml(ctx, 200, newRecordPage(ctx, d.doctor, { values: {}, habits: [] }));
  });

  r.get('/dashboard/appointments/:id/file', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const f = await fileForAppointment(ctx.deps.db, d.user.id, uuidParam(ctx, 'id'));
    if (f.kind === 'existing') return redirect(ctx, href(ctx, `/dashboard/patients/${f.recordId}/visits/new`, { appointment: ctx.params['id'], ...(f.matched ? { ok: 'fileFoundByPhone' } : {}) }));
    sendHtml(ctx, 200, newRecordPage(ctx, d.doctor, { values: { fullName: f.patientName, phone: '0' + f.patientPhone.slice(3) }, habits: [], appointment: f, linkError: errorFrom(ctx) }));
  });

  r.post('/dashboard/patients', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const { input, values, habits } = recordForm(ctx);
    const appointmentId = optionalUuid(formValue(ctx, 'appointment'));
    const newPerson = formValue(ctx, 'newPerson') === 'yes';
    const result = await createRecord(ctx.deps, d.user.id, input, { consent: values['consent'] === 'yes', appointmentId, newPerson }, ctx.ip);
    if ('errors' in result || 'samePhone' in result) {
      const appointment = appointmentId ? await fileForAppointment(ctx.deps.db, d.user.id, appointmentId) : null;
      return sendHtml(ctx, 422, newRecordPage(ctx, d.doctor, {
        values,
        habits,
        errors: 'errors' in result ? result.errors : undefined,
        samePhone: 'samePhone' in result ? result.samePhone : undefined,
        appointment: appointment?.kind === 'new' ? appointment : undefined,
      }));
    }
    // Same mobile and name: the existing file was opened and the new details were added to it.
    const ok = result.merged ? 'fileFoundByPhone' : 'fileCreated';
    redirect(ctx, appointmentId
      ? href(ctx, `/dashboard/patients/${result.id}/visits/new`, { appointment: appointmentId, ...(result.merged ? { ok } : {}) })
      : href(ctx, `/dashboard/patients/${result.id}`, { ok }));
  });

  r.get('/dashboard/patients/:id', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const record = await getRecord(ctx.deps.db, d.user.id, id);
    await auditRecordView(ctx.deps.db, d.user.id, id, ctx.ip);
    const notice = noticeFrom(ctx);
    const err = errorFrom(ctx);
    const shown = ctx.query.get('h') ?? undefined;
    sendHtml(ctx, 200, recordPage(ctx, d.doctor, record, d.user.actingAssistantId ? [] : await listVisits(ctx.deps.db, d.user.id, id),
      notice ? { kind: 'success', key: notice } : err ? { kind: 'error', key: err } : undefined, undefined,
      { photos: await listHistoryPhotos(ctx.deps.db, d.user.id, id), ...(shown ? { shown } : {}) }));
  });

  // ---- link a walk-in file to the patient's Tabeeby account with the code they show
  r.post('/dashboard/patients/:id/link-code', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const check = await checkLinkCode(ctx.deps, d.user.id, id, formValue(ctx, 'code'));
    const record = await getRecord(ctx.deps.db, d.user.id, id);
    const visits = d.user.actingAssistantId ? [] : await listVisits(ctx.deps.db, d.user.id, id);
    const history = { photos: await listHistoryPhotos(ctx.deps.db, d.user.id, id) };
    if (!check.ok) return sendHtml(ctx, 422, recordPage(ctx, d.doctor, record, visits, { kind: 'error', key: check.error }, undefined, history));
    sendHtml(ctx, 200, recordPage(ctx, d.doctor, record, visits, undefined, { owner: check.owner, code: check.code }, history));
  });

  r.post('/dashboard/patients/:id/link-code/confirm', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const problem = await confirmLinkCode(ctx.deps, d.user.id, id, formValue(ctx, 'code'), ctx.ip);
    if (problem) {
      const record = await getRecord(ctx.deps.db, d.user.id, id);
      return sendHtml(ctx, 422, recordPage(ctx, d.doctor, record, d.user.actingAssistantId ? [] : await listVisits(ctx.deps.db, d.user.id, id), { kind: 'error', key: problem },
        undefined, { photos: await listHistoryPhotos(ctx.deps.db, d.user.id, id) }));
    }
    redirect(ctx, href(ctx, `/dashboard/patients/${id}`, { ok: 'fileLinkedByCode' }));
  });

  r.get('/dashboard/patients/:id/edit', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const record = await getRecord(ctx.deps.db, d.user.id, uuidParam(ctx, 'id'));
    sendHtml(ctx, 200, editRecordPage(ctx, d.doctor, record, { values: recordValuesFrom(record, ctx.user?.country), habits: record.habits }));
  });

  r.post('/dashboard/patients/:id', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const { input, values, habits } = recordForm(ctx);
    const problem = await updateRecord(ctx.deps, d.user.id, id, input, ctx.ip);
    if (problem) {
      const record = await getRecord(ctx.deps.db, d.user.id, id);
      return sendHtml(ctx, 422, editRecordPage(ctx, d.doctor, record, { values, habits, errors: problem.errors }));
    }
    redirect(ctx, href(ctx, `/dashboard/patients/${id}`, { ok: 'saved' }));
  });

  r.post('/dashboard/patients/:id/link', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const appointmentId = optionalUuid(formValue(ctx, 'appointment'));
    if (!appointmentId) throw notFound();
    const problem = await linkRecord(ctx.deps, d.user.id, id, appointmentId, ctx.ip);
    if (problem) return redirect(ctx, href(ctx, `/dashboard/appointments/${appointmentId}/file`, { error: problem }));
    redirect(ctx, href(ctx, `/dashboard/patients/${id}/visits/new`, { appointment: appointmentId }));
  });

  // ---- doctor: visits
  r.get('/dashboard/patients/:id/visits/new', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const record = await getRecord(ctx.deps.db, d.user.id, uuidParam(ctx, 'id'));
    const appointmentId = optionalUuid(ctx.query.get('appointment'));
    const [medicines, labSets, rxForms] = await Promise.all([listDoctorMedicines(ctx.deps.db, d.user.id), listLabSets(ctx.deps.db, d.user.id), listRxForms(ctx.deps.db, d.user.id)]);
    sendHtml(ctx, 200, newVisitPage(ctx, d.doctor, record, { appointmentId, medicines, labSets, rxForms, notice: noticeFrom(ctx) }));
  });

  r.post('/dashboard/patients/:id/visits', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const appointmentId = optionalUuid(formValue(ctx, 'appointment'));
    const notes = notesForm(ctx);
    const rx = await rxFormWithTicks(ctx, d.user.id);
    const lab = await labForm(ctx, d.user.id);
    const hasPhotos = ctx.files.some((f) => f.field === 'photos' && f.data.length > 0);
    // A bad photo stops the save before anything is written (so no empty visit is left behind).
    const badPhoto = hasPhotos ? checkVisitPhotos(ctx.files, ctx.deps.cfg.MAX_UPLOAD_BYTES) : null;
    const result = badPhoto ? { errors: { general: badPhoto } } : await createVisit(ctx.deps, d.user.id, id, { notes, appointmentId, rx, lab, hasPhotos }, ctx.ip);
    if ('errors' in result) {
      const [record, medicines, labSets, rxForms] = await Promise.all([getRecord(ctx.deps.db, d.user.id, id), listDoctorMedicines(ctx.deps.db, d.user.id), listLabSets(ctx.deps.db, d.user.id), listRxForms(ctx.deps.db, d.user.id)]);
      return sendHtml(ctx, 422, newVisitPage(ctx, d.doctor, record, { appointmentId, notes, rx, lab, errors: result.errors, medicines, labSets, rxForms }));
    }
    // Photos chosen on the new-visit form are added once the visit exists.
    const photoError = ctx.files.some((f) => f.field === 'photos' && f.data.length > 0)
      ? await addVisitPhotos(ctx.deps, d.user.id, result.id, ctx.files, ctx.ip)
      : null;
    const setError = await saveSetIfAsked(ctx, d.user.id, lab);
    const problem = photoError ?? setError;
    // "Save and print": straight to the printable prescription / requests (if there is anything to print).
    if (!problem && formValue(ctx, 'after') === 'print') return redirect(ctx, href(ctx, `/dashboard/visits/${result.id}/print`, { auto: '1' }));
    redirect(ctx, href(ctx, `/dashboard/visits/${result.id}`, problem ? { error: problem } : { ok: lab.saveAs?.trim() ? 'visitSavedSet' : 'visitSaved' }));
  });

  r.get('/dashboard/visits/:id/print', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const { header, rxs, labs } = await getVisitForPrint(ctx.deps.db, d.user.id, id);
    if (!rxs.length && !labs.length) return redirect(ctx, href(ctx, `/dashboard/visits/${id}`, { error: 'visit.nothingToPrint' }));
    sendHtml(ctx, 200, visitPrintPage(ctx, await getReference(ctx.deps.db), header, rxs, labs, href(ctx, `/dashboard/visits/${id}`), ctx.query.get('auto') === '1'));
  });

  r.post('/dashboard/visits/:id/photos', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const err = await addVisitPhotos(ctx.deps, d.user.id, id, ctx.files, ctx.ip);
    redirect(ctx, href(ctx, `/dashboard/visits/${id}`, err ? { error: err } : { ok: 'photosAdded' }) + '#photos');
  });

  const ok = (ctx: Ctx): { kind: 'success' | 'error'; key: MessageKey } | undefined => {
    const n = noticeFrom(ctx);
    if (n) return { kind: 'success', key: n };
    const e = errorFrom(ctx);
    return e ? { kind: 'error', key: e } : undefined;
  };

  // ---- Quick additions for doctors without the full clinic system ("Tabeeby visits")
  async function quickDoctor(ctx: Ctx): Promise<{ user: SessionUser; doctor: OwnDoctor } | null> {
    const user = requireDoctor(ctx, 'schedule');
    if (!user) return null;
    if (!(await quickRecordAvailable(ctx.deps.db, user.id))) throw notFound();
    return { user, doctor: await getOwnDoctor(ctx.deps.db, user.id) };
  }

  r.get('/dashboard/quick', async (ctx) => {
    const q = await quickDoctor(ctx);
    if (!q) return;
    sendHtml(ctx, 200, quickListPage(ctx, q.doctor, await listQuickVisits(ctx.deps.db, q.user.id), ok(ctx)));
  });

  r.get('/dashboard/quick/:id', async (ctx) => {
    const q = await quickDoctor(ctx);
    if (!q) return;
    const visit = await getQuickVisit(ctx.deps.db, q.user.id, uuidParam(ctx, 'id'));
    sendHtml(ctx, 200, quickAddPage(ctx, q.doctor, visit, { medicines: await listDoctorMedicines(ctx.deps.db, q.user.id), rxForms: await listRxForms(ctx.deps.db, q.user.id), notice: ok(ctx) }));
  });

  r.post('/dashboard/quick/:id', async (ctx) => {
    const q = await quickDoctor(ctx);
    if (!q) return;
    const id = uuidParam(ctx, 'id');
    const rx = await rxFormWithTicks(ctx, q.user.id);
    const lab = await labForm(ctx, q.user.id);
    const result = await addQuickRecord(ctx.deps, q.user.id, q.user.actingAssistantId ?? q.user.id, id, { rx, lab, files: ctx.files }, ctx.ip);
    if ('encounterId' in result) return redirect(ctx, href(ctx, `/dashboard/quick/${id}`, { ok: 'quickSaved' }));
    const visit = await getQuickVisit(ctx.deps.db, q.user.id, id);
    sendHtml(ctx, 422, quickAddPage(ctx, q.doctor, visit, {
      rx, lab, medicines: await listDoctorMedicines(ctx.deps.db, q.user.id), rxForms: await listRxForms(ctx.deps.db, q.user.id),
      ...('problem' in result ? { problem: result.problem } : { error: result.error }),
    }));
  });

  // ---- Fixed prescription forms (set up once; ticked on each visit)
  r.get('/dashboard/rx-forms', async (ctx) => {
    const user = requireDoctor(ctx);
    if (!user) return;
    const doctor = await getOwnDoctor(ctx.deps.db, user.id);
    sendHtml(ctx, 200, rxFormsListPage(ctx, doctor, await listRxForms(ctx.deps.db, user.id), ok(ctx)));
  });

  r.get('/dashboard/rx-forms/new', async (ctx) => {
    const user = requireDoctor(ctx);
    if (!user) return;
    sendHtml(ctx, 200, rxFormEditPage(ctx, await getOwnDoctor(ctx.deps.db, user.id), {}));
  });

  const saveForm = async (ctx: Ctx, id?: string) => {
    const user = requireDoctor(ctx);
    if (!user) return;
    const lines = rxForm(ctx).lines;
    const name = formValue(ctx, 'name');
    const photo = ctx.files.find((f) => f.field === 'photo' && f.data.length > 0);
    const result = await saveRxForm(ctx.deps, user.id, { ...(id ? { id } : {}), name, lines, ...(photo ? { photo } : {}), removePhoto: formValue(ctx, 'removePhoto') === 'yes' }, ctx.ip);
    if ('id' in result) return redirect(ctx, href(ctx, '/dashboard/rx-forms', { ok: 'rxFormSaved' }));
    const doctor = await getOwnDoctor(ctx.deps.db, user.id);
    const form = id ? await getRxForm(ctx.deps.db, user.id, id) : undefined;
    sendHtml(ctx, 422, rxFormEditPage(ctx, doctor, { ...(form ? { form } : {}), name, lines, errors: result.errors, ...(result.line ? { line: result.line } : {}) }));
  };
  r.post('/dashboard/rx-forms', (ctx) => saveForm(ctx));

  r.get('/dashboard/rx-forms/:id', async (ctx) => {
    const user = requireDoctor(ctx);
    if (!user) return;
    const form = await getRxForm(ctx.deps.db, user.id, uuidParam(ctx, 'id'));
    sendHtml(ctx, 200, rxFormEditPage(ctx, await getOwnDoctor(ctx.deps.db, user.id), { form }));
  });

  r.post('/dashboard/rx-forms/:id', (ctx) => saveForm(ctx, uuidParam(ctx, 'id')));

  r.post('/dashboard/rx-forms/:id/remove', async (ctx) => {
    const user = requireDoctor(ctx);
    if (!user) return;
    await removeRxForm(ctx.deps.db, user.id, uuidParam(ctx, 'id'), ctx.ip);
    redirect(ctx, href(ctx, '/dashboard/rx-forms', { ok: 'rxFormRemoved' }));
  });

  // The photo of the paper form: the doctor, and his secretary when adding to a patient's record.
  r.get('/dashboard/rx-forms/:id/photo', async (ctx) => {
    const user = requireDoctor(ctx, 'schedule');
    if (!user) return;
    const photo = await readRxFormPhoto(ctx.deps, user.id, uuidParam(ctx, 'id'));
    applyDocumentHeaders(ctx.res);
    ctx.res.statusCode = 200;
    ctx.res.setHeader('Content-Type', photo.mime);
    ctx.res.setHeader('Content-Disposition', 'inline');
    ctx.res.end(photo.data);
  });

  // ---- Photos of the patient's history written on paper (patient file)
  r.post('/dashboard/patients/:id/history-photos', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const err = await addHistoryPhotos(ctx.deps, d.user.id, d.user.actingAssistantId ?? d.user.id, id, ctx.files, ctx.ip);
    redirect(ctx, href(ctx, `/dashboard/patients/${id}`, err ? { error: err } : { ok: 'histSaved' }) + '#history');
  });

  r.get('/dashboard/history-photos/:id', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const photo = await readHistoryPhoto(ctx.deps, d.user.id, uuidParam(ctx, 'id'));
    applyDocumentHeaders(ctx.res);
    ctx.res.statusCode = 200;
    ctx.res.setHeader('Content-Type', photo.mime);
    ctx.res.setHeader('Content-Disposition', 'inline');
    ctx.res.end(photo.data);
  });

  r.post('/dashboard/history-photos/:id/remove', async (ctx) => {
    const d = await recordsDoctor(ctx, 'files');
    if (!d) return;
    const recordId = await removeHistoryPhoto(ctx.deps, d.user.id, d.user.actingAssistantId ?? d.user.id, uuidParam(ctx, 'id'), ctx.ip);
    redirect(ctx, href(ctx, `/dashboard/patients/${recordId}`, { ok: 'histRemoved' }) + '#history');
  });

  r.get('/dashboard/visit-photos/:id', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const photo = await readVisitPhoto(ctx.deps, d.user.id, uuidParam(ctx, 'id'));
    applyDocumentHeaders(ctx.res);
    ctx.res.statusCode = 200;
    ctx.res.setHeader('Content-Type', photo.mime);
    ctx.res.setHeader('Content-Disposition', 'inline');
    ctx.res.end(photo.data);
  });

  r.post('/dashboard/visit-photos/:id/remove', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const visitId = await removeVisitPhoto(ctx.deps, d.user.id, uuidParam(ctx, 'id'), ctx.ip);
    redirect(ctx, href(ctx, `/dashboard/visits/${visitId}`, { ok: 'photoRemovedVisit' }) + '#photos');
  });

  r.get('/dashboard/visits/:id', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (d) await renderVisit(ctx, d, uuidParam(ctx, 'id'));
  });

  r.post('/dashboard/visits/:id', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const notes = notesForm(ctx);
    const errors = await updateVisitNotes(ctx.deps, d.user.id, id, notes, ctx.ip);
    if (errors) return renderVisit(ctx, d, id, { notesErrors: errors, notesValues: notes }, 422);
    redirect(ctx, href(ctx, `/dashboard/visits/${id}`, { ok: 'saved' }));
  });

  r.post('/dashboard/visits/:id/prescriptions', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const rx = await rxFormWithTicks(ctx, d.user.id);
    const problem = await addPrescription(ctx.deps, d.user.id, id, rx, ctx.ip);
    if (problem) return renderVisit(ctx, d, id, { rx, rxError: problem }, 422);
    redirect(ctx, href(ctx, `/dashboard/visits/${id}`, { ok: 'rxIssued' }));
  });

  r.post('/dashboard/visits/:id/lab-orders', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const id = uuidParam(ctx, 'id');
    const lab = await labForm(ctx, d.user.id);
    const problem = await addLabOrder(ctx.deps, d.user.id, id, lab, ctx.ip);
    if (problem) return renderVisit(ctx, d, id, { lab, labError: problem }, 422);
    const setError = await saveSetIfAsked(ctx, d.user.id, lab);
    redirect(ctx, href(ctx, `/dashboard/visits/${id}`, setError ? { error: setError } : { ok: lab.saveAs?.trim() ? 'labIssuedSet' : 'labIssued' }));
  });

  // ---- doctor: results of their orders, to review
  r.get('/dashboard/results', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const which = ctx.query.get('tab') === 'reviewed' ? 'reviewed' : 'pending';
    const [list, pending] = await Promise.all([doctorResults(ctx.deps.db, d.user.id, which), countResultsToReview(ctx.deps.db, d.user.id)]);
    const n = noticeFrom(ctx);
    const e = errorFrom(ctx);
    sendHtml(ctx, 200, resultsPage(ctx, d.doctor, which, list, pending, n ? { kind: 'success', key: n } : e ? { kind: 'error', key: e } : undefined));
  });

  r.post('/dashboard/results/:id/review', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const problem = await reviewResults(ctx.deps, d.user.id, uuidParam(ctx, 'id'), { comment: formValue(ctx, 'comment'), followUp: formValue(ctx, 'followUp') === 'yes' }, ctx.ip);
    redirect(ctx, href(ctx, '/dashboard/results', problem ? { error: problem } : { ok: 'resReviewed' }));
  });

  // ---- doctor: quick lab sets
  r.get('/dashboard/lab-sets', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const n = noticeFrom(ctx);
    sendHtml(ctx, 200, labSetsPage(ctx, d.doctor, await listLabSets(ctx.deps.db, d.user.id), { notice: n ? { kind: 'success', key: n } : undefined }));
  });

  r.post('/dashboard/lab-sets', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const values = { name: formValue(ctx, 'name'), codes: fieldAll(ctx.form, 'lab_code'), other: formValue(ctx, 'lab_other') };
    const problem = await saveLabSet(ctx.deps, d.user.id, { name: values.name, codes: values.codes, otherNames: values.other.split(/\r?\n/) }, ctx.ip);
    if (problem) return sendHtml(ctx, 422, labSetsPage(ctx, d.doctor, await listLabSets(ctx.deps.db, d.user.id), { error: problem, values }));
    redirect(ctx, href(ctx, '/dashboard/lab-sets', { ok: 'labSetSaved' }));
  });

  r.post('/dashboard/lab-sets/:id/delete', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    await deleteLabSet(ctx.deps, d.user.id, uuidParam(ctx, 'id'), ctx.ip);
    redirect(ctx, href(ctx, '/dashboard/lab-sets', { ok: 'labSetDeleted' }));
  });

  for (const [path, kind] of [['prescriptions', 'prescription'], ['lab-orders', 'lab_order']] as const) {
    r.post(`/dashboard/${path}/:id/void`, async (ctx) => {
      const d = await recordsDoctor(ctx);
      if (!d) return;
      const result = await voidOrder(ctx.deps, d.user.id, kind, uuidParam(ctx, 'id'), formValue(ctx, 'reason'), ctx.ip);
      redirect(ctx, href(ctx, `/dashboard/visits/${result.encounterId}`, 'error' in result ? { error: result.error } : { ok: 'voided' }));
    });
  }

  r.get('/dashboard/prescriptions/:id/print', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const { header, rx } = await getPrescriptionForPrint(ctx.deps.db, { doctorId: d.user.id }, uuidParam(ctx, 'id'));
    sendHtml(ctx, 200, prescriptionPrintPage(ctx, await getReference(ctx.deps.db), header, rx, href(ctx, `/dashboard/visits/${rx.encounter_id}`)));
  });

  r.get('/dashboard/lab-orders/:id/print', async (ctx) => {
    const d = await recordsDoctor(ctx);
    if (!d) return;
    const { header, lab } = await getLabOrderForPrint(ctx.deps.db, { doctorId: d.user.id }, uuidParam(ctx, 'id'));
    sendHtml(ctx, 200, labOrderPrintPage(ctx, await getReference(ctx.deps.db), header, lab, href(ctx, `/dashboard/visits/${lab.encounter_id}`)));
  });

  // ---- patient: their own prescriptions and lab orders (never the doctor's notes)
  r.get('/prescriptions/:id', async (ctx) => {
    const user = requireUser(ctx, 'patient');
    const { header, rx } = await getPrescriptionForPrint(ctx.deps.db, { patientId: user.id }, uuidParam(ctx, 'id'));
    if (rx.status !== 'active') throw notFound();
    sendHtml(ctx, 200, prescriptionPrintPage(ctx, await getReference(ctx.deps.db), header, rx, href(ctx, '/health-record')));
  });

  r.get('/lab-orders/:id', async (ctx) => {
    const user = requireUser(ctx, 'patient');
    const { header, lab } = await getLabOrderForPrint(ctx.deps.db, { patientId: user.id }, uuidParam(ctx, 'id'));
    if (lab.status !== 'active') throw notFound();
    sendHtml(ctx, 200, labOrderPrintPage(ctx, await getReference(ctx.deps.db), header, lab, href(ctx, '/health-record'), true));
  });
}
