import { useCallback, useState, type ReactNode } from 'react';

export interface Col<T> {
  id: string;
  label: string;
  numeric?: boolean;
  /** Cannot be hidden (keeps the table identifiable). */
  locked?: boolean;
  defaultHidden?: boolean;
  /** Sortable columns give the value to sort by. */
  sortValue?: (row: T) => string | number;
  render: (row: T) => ReactNode;
  className?: string;
}

const read = (key: string): string[] | null => {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : null;
  } catch {
    return null;
  }
};

/** Remembers hidden columns per table in localStorage (falls back to defaults if unavailable). */
export function useColumns<T>(storageKey: string, cols: Array<Col<T>>) {
  const key = `announcarr-columns-${storageKey}`;
  const [hidden, setHidden] = useState<Set<string>>(
    () => new Set(read(key) ?? cols.filter((c) => c.defaultHidden).map((c) => c.id)),
  );

  const save = useCallback(
    (next: Set<string>) => {
      setHidden(next);
      try {
        localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        /* storage unavailable: the choice just won't persist */
      }
    },
    [key],
  );

  const toggle = (id: string) => {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    save(next);
  };
  const reset = () => save(new Set(cols.filter((c) => c.defaultHidden).map((c) => c.id)));
  const visible = cols.filter((c) => c.locked || !hidden.has(c.id));
  return { visible, hidden, toggle, reset };
}

export function ColumnPicker<T>({ cols, hidden, toggle, reset }: { cols: Array<Col<T>>; hidden: Set<string>; toggle: (id: string) => void; reset: () => void }) {
  return (
    <details className="picker">
      <summary>Columns</summary>
      <div className="menu">
        {cols.map((c) => (
          <label key={c.id} className="check">
            <input type="checkbox" checked={c.locked || !hidden.has(c.id)} disabled={c.locked} onChange={() => toggle(c.id)} /> {c.label}
          </label>
        ))}
        <button type="button" onClick={reset}>Reset to default</button>
      </div>
    </details>
  );
}
