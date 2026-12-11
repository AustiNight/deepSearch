// Saved reports, kept in this browser (IndexedDB). No count cap: every finished report is kept
// until the user deletes it. If the browser refuses to store more (quota), the error is thrown
// to the caller, which shows it to the user; nothing is dropped silently.
import type { FinalReport } from '../types';
import { expirePlacesContent } from './placesRetention';

const DB_NAME = 'deepsearch-history';
const DB_VERSION = 1;
const STORE = 'reports';

export type SavedReportSummary = {
  id: string;
  title: string;
  query: string;
  completedAt: number;
  costUsd: number | null;
  webSearchCalls: number | null;
  sections: number;
};

type SavedReportRecord = SavedReportSummary & { report: FinalReport };

const openDb = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
  if (typeof indexedDB === 'undefined') {
    reject(new Error('This browser has no IndexedDB, so reports cannot be saved here. Use Export JSON to keep a copy.'));
    return;
  }
  const req = indexedDB.open(DB_NAME, DB_VERSION);
  req.onupgradeneeded = () => {
    const db = req.result;
    if (!db.objectStoreNames.contains(STORE)) {
      const store = db.createObjectStore(STORE, { keyPath: 'id' });
      store.createIndex('completedAt', 'completedAt');
    }
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error || new Error('Could not open the saved-reports database.'));
  req.onblocked = () => reject(new Error('Saved-reports database is blocked by another open tab. Close other DeepSearch tabs and retry.'));
});

const describeStorageError = (error: unknown) => {
  const name = (error as any)?.name || '';
  const message = (error as any)?.message || String(error || 'unknown error');
  if (name === 'QuotaExceededError' || /quota/i.test(message)) {
    return 'Browser storage is full, so this report was NOT saved to history. Delete old reports from the list (or Export JSON) and it will save next time.';
  }
  return `Could not save this report to history: ${message}`;
};

const tx = async <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> => {
  const db = await openDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const store = transaction.objectStore(STORE);
      const request = fn(store);
      let value: T | undefined;
      if (request) request.onsuccess = () => { value = request.result; };
      transaction.oncomplete = () => resolve(value);
      transaction.onerror = () => reject(transaction.error || (request ? request.error : null));
      transaction.onabort = () => reject(transaction.error || (request ? request.error : null) || new Error('Storage transaction aborted.'));
    });
  } finally {
    db.close();
  }
};

const toSummary = (record: SavedReportRecord): SavedReportSummary => ({
  id: record.id,
  title: record.title,
  query: record.query,
  completedAt: record.completedAt,
  costUsd: record.costUsd,
  webSearchCalls: record.webSearchCalls,
  sections: record.sections
});

export const saveReportToHistory = async (report: FinalReport): Promise<SavedReportSummary> => {
  const completedAt = report.completedAt || Date.now();
  const record: SavedReportRecord = {
    id: `${completedAt}-${Math.random().toString(36).slice(2, 8)}`,
    title: report.title || report.query || 'Untitled report',
    query: report.query || '',
    completedAt,
    costUsd: report.runCost ? report.runCost.costUsd : null,
    webSearchCalls: report.runCost ? report.runCost.webSearchCalls : null,
    sections: Array.isArray(report.sections) ? report.sections.length : 0,
    report: JSON.parse(JSON.stringify({ ...report, savedId: undefined }))
  };
  try {
    await tx('readwrite', (store) => store.put(record));
  } catch (error) {
    throw new Error(describeStorageError(error));
  }
  return toSummary(record);
};

// Google Places 30-day rule: see placesRetention.ts. Applied whenever saved reports are listed
// or opened, and the trimmed report is written back, so expired details leave this browser's storage.
export { expirePlacesContent, PLACES_CONTENT_MAX_AGE_MS } from './placesRetention';

const expireStoredPlaces = async (records: SavedReportRecord[]) => {
  for (const record of records) {
    const { report, changed } = expirePlacesContent(record.report);
    if (changed) {
      record.report = report;
      await tx('readwrite', (store) => store.put(record));
    }
  }
};

export const listSavedReports = async (): Promise<SavedReportSummary[]> => {
  const all = (await tx<SavedReportRecord[]>('readonly', (store) => store.getAll() as IDBRequest<SavedReportRecord[]>)) || [];
  await expireStoredPlaces(all);
  return all.map(toSummary).sort((a, b) => b.completedAt - a.completedAt);
};

export const loadSavedReport = async (id: string): Promise<FinalReport | null> => {
  const record = await tx<SavedReportRecord>('readonly', (store) => store.get(id) as IDBRequest<SavedReportRecord>);
  if (record) await expireStoredPlaces([record]);
  return record ? { ...record.report, savedId: record.id } : null;
};

/** Write a changed saved report back (for example after a Places refresh). */
export const updateSavedReport = async (id: string, report: FinalReport): Promise<void> => {
  const record = await tx<SavedReportRecord>('readonly', (store) => store.get(id) as IDBRequest<SavedReportRecord>);
  if (!record) throw new Error('That saved report could not be found. It may have been deleted in another tab.');
  record.report = JSON.parse(JSON.stringify({ ...report, savedId: undefined }));
  try {
    await tx('readwrite', (store) => store.put(record));
  } catch (error) {
    throw new Error(describeStorageError(error));
  }
};

export const deleteSavedReport = async (id: string): Promise<void> => {
  await tx('readwrite', (store) => store.delete(id));
};
