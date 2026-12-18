// Input checks shared by every API route.
//
// Dates: every date the API accepts is an ISO calendar date (YYYY-MM-DD) inside the range the books
// support. A wrong date is answered with 400 before any handler runs, so it can never reach the
// in-memory books or MySQL (MySQL rejects impossible dates such as 2026-02-30, and a rejected write
// used to leave the bad record in memory and fail every later save).
import type { NextFunction, Request, Response } from 'express';

/** Earliest and latest dates accepted on transactions and settings. */
// The upper limit is MySQL's: the app itself uses dates such as 2999-12-31 for "no end" (report
// filters, estimates that never expire).
export const MIN_DATE = '1900-01-01';
export const MAX_DATE = '9999-12-31';

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIME = /^T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/;

/** True for a real calendar date written YYYY-MM-DD (no 30 February, no month 13). */
export function isCalendarDate(v: string): boolean {
  const m = ISO_DATE.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1) return false;
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return d <= days;
}

/** The problem with a date value, or undefined when it is fine. Empty values are left to the handler. */
export function dateProblem(value: unknown, label = 'Date', max = MAX_DATE): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return `${label} must be a date in the format YYYY-MM-DD`;
  const v = value.trim();
  if (!v) return undefined;
  const day = v.slice(0, 10);
  const rest = v.slice(10);
  if (!ISO_DATE.test(day) || (rest && !ISO_TIME.test(rest))) return `${label} "${v}" is not a valid date. Use the format YYYY-MM-DD`;
  if (!isCalendarDate(day)) return `${label} "${v}" is not a real calendar date`;
  if (day < MIN_DATE || day > max) return `${label} must be between ${MIN_DATE.slice(0, 4)} and ${max.slice(0, 4)}`;
  return undefined;
}

/** Body keys that hold a date: date, ...Date (dueDate, startDate) and ...On (startOn, endsOn, expiresOn). */
const DATE_KEY = /^(date|[a-z][A-Za-z]*Date|[a-z][A-Za-z]*On|asOf)$/;
const label = (k: string) => (k === 'date' ? 'Date' : k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()));

function findBadDate(v: unknown, depth = 0): string | undefined {
  if (depth > 6 || v === null || typeof v !== 'object') return undefined;
  if (Array.isArray(v)) {
    for (const x of v) {
      const bad = findBadDate(x, depth + 1);
      if (bad) return bad;
    }
    return undefined;
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    // free-form values chosen by the user, and import column mappings ({ date: 0 } = first column)
    if (k === 'customFields' || k === 'mapping') continue;
    if (DATE_KEY.test(k) && typeof x !== 'boolean') {
      const bad = dateProblem(x, label(k));
      if (bad) return bad;
    } else if (x && typeof x === 'object') {
      const bad = findBadDate(x, depth + 1);
      if (bad) return bad;
    }
  }
  return undefined;
}

/** Express middleware: 400 for any invalid date in the JSON body or in the from/to/asOf/date query. */
export function dateGuard(req: Request, res: Response, next: NextFunction) {
  let bad: string | undefined;
  for (const k of ['from', 'to', 'asOf', 'date'] as const) {
    if (k === 'to' && /\/convert$/.test(req.path)) continue; // ?to=<document kind>
    const v = req.query[k];
    if (typeof v === 'string' && v) bad = dateProblem(v, k === 'asOf' ? 'As of date' : k === 'from' ? 'From date' : k === 'to' ? 'To date' : 'Date');
    if (bad) break;
  }
  if (!bad && req.method !== 'GET' && req.body && typeof req.body === 'object') bad = findBadDate(req.body);
  if (bad) {
    res.status(400).json({ error: bad });
    return;
  }
  next();
}
