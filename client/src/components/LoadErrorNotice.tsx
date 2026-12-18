import { useEffect, useState } from 'react';
import { useQueryClient, type Query } from '@tanstack/react-query';
import { AlertTriangle, RotateCw } from 'lucide-react';
import { ApiError } from '../api';

/** A query the page is showing that failed to load (sign-in problems are handled by the sign-in redirect). */
const failed = (q: Query) => q.state.status === 'error' && q.getObserversCount() > 0 && !(q.state.error instanceof ApiError && q.state.error.status === 401);

/**
 * Shown above the page when data for it could not be loaded, so a failed request never looks like an
 * endless "Loading…" or an empty list. Retry fetches only the failed requests again.
 */
export function LoadErrorNotice() {
  const qc = useQueryClient();
  const [errors, setErrors] = useState<Query[]>([]);
  useEffect(() => {
    const cache = qc.getQueryCache();
    const update = () => setErrors(cache.getAll().filter(failed));
    update();
    return cache.subscribe(update);
  }, [qc]);
  if (!errors.length) return null;
  const first = errors[0].state.error as Error | null;
  const retrying = errors.some((q) => q.state.fetchStatus === 'fetching');
  const retry = () => errors.forEach((q) => qc.refetchQueries({ queryKey: q.queryKey, exact: true }));
  return (
    <div role="alert" className="no-print m-3 flex flex-wrap items-center gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">
      <AlertTriangle size={16} className="shrink-0" />
      <span className="flex-1">Could not load this page's data{first?.message && !/^Failed to fetch$/i.test(first.message) ? `: ${first.message}` : '. Check your connection'}.</span>
      <button className="btn-secondary" onClick={retry} disabled={retrying}>
        <RotateCw size={14} className={retrying ? 'animate-spin' : ''} /> {retrying ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  );
}
