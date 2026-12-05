import type { Deps } from '../http/context.js';

/*
 * Labs, pharmacies and scan centres used to upload verification documents. They no longer do
 * (the team checks the licence number), but files left waiting from an unfinished sign-up form
 * are still removed after a day.
 */
const PENDING_HOURS = 24;

/** Old kept files nobody came back for. */
export async function purgePendingUploads(deps: Pick<Deps, 'db' | 'storage'>): Promise<number> {
  const { rows } = await deps.db.query<{ id: string; storage_key: string }>(
    `delete from pending_uploads where created_at < now() - make_interval(hours => $1) returning id, storage_key`,
    [PENDING_HOURS],
  );
  for (const r of rows) await deps.storage.remove(r.storage_key).catch(() => undefined);
  return rows.length;
}
