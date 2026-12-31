import { useEffect, useRef, useState } from 'react';

interface Loaded<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
}

const RECHECK_MS = 2000;

/**
 * One answer about one session. It loads when a view first needs it and stays
 * until the session or the selection changes. The answer of an earlier session
 * is dropped, and an answer that the server still prepares is asked for again.
 */
export function useSessionData<T extends object>(
  sessionId: string | null,
  selection: number | undefined,
  wanted: boolean,
  load: (id: string) => Promise<T>,
): Loaded<T> {
  const key = sessionId ? `${sessionId}:${selection ?? 0}` : null;
  const [state, setState] = useState<{ key: string | null; data: T | null; error: string | null }>({ key: null, data: null, error: null });
  const settled = useRef<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!sessionId || !key || !wanted || settled.current === key) return;
    let dropped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      loadRef.current(sessionId).then(
        (data) => {
          if (dropped) return;
          setState({ key, data, error: null });
          if ((data as { _computing?: boolean })._computing) timer = setTimeout(ask, RECHECK_MS);
          else settled.current = key;
        },
        (err) => {
          if (dropped) return;
          settled.current = key;
          setState({ key, data: null, error: err instanceof Error ? err.message : 'The request failed' });
        },
      );
    };
    ask();
    return () => {
      dropped = true;
      clearTimeout(timer);
    };
  }, [sessionId, key, wanted]);

  const current = state.key === key;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    loading: wanted && key !== null && !(current && (state.data || state.error)),
  };
}
