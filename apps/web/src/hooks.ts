import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

/** Fetch `path` now and then every `intervalMs`. Keeps the last good data and reports staleness. */
export function usePoll<T>(path: string, intervalMs = 5000) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const pathRef = useRef(path);
  pathRef.current = path;

  const load = useCallback(async () => {
    try {
      const d = await api<T>(pathRef.current);
      setData(d);
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    }
  }, []);

  useEffect(() => {
    void load();
    if (!intervalMs) return;
    const t = setInterval(() => void load(), intervalMs);
    return () => clearInterval(t);
  }, [load, path, intervalMs]);

  return { data, error, reload: load };
}

export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
