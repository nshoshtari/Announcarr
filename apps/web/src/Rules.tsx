import { useState } from 'react';
import { api, type CleanupAction, type Rule, type Settings } from './api';
import { ErrorNote, Field, PageHead } from './components';
import { ACTION_LABEL, duration, ratio, splitList } from './format';
import { usePoll } from './hooks';

interface Form {
  id?: number;
  name: string;
  hosts: string;
  minRatio: string;
  minSeedHours: string;
  graceMinutes: string;
  action: CleanupAction;
  enabled: boolean;
}

const toForm = (r: Rule): Form => ({
  id: r.id, name: r.name, hosts: r.hosts.join(', '), minRatio: String(r.minRatio), minSeedHours: String(r.minSeedSeconds / 3600),
  graceMinutes: String(r.graceSeconds / 60), action: r.action, enabled: r.enabled,
});

const toBody = (f: Form) => ({
  name: f.name,
  hosts: splitList(f.hosts.replace(/\s+/g, ',')),
  minRatio: Number(f.minRatio),
  minSeedSeconds: Math.round(Number(f.minSeedHours) * 3600),
  graceSeconds: Math.round(Number(f.graceMinutes) * 60),
  action: f.action,
  enabled: f.enabled,
});

export function RulesPage() {
  const { data, error, reload } = usePoll<Rule[]>('/api/rules', 0);
  const { data: settings } = usePoll<Settings>('/api/settings', 0);
  const [form, setForm] = useState<Form | null>(null);
  const [err, setErr] = useState<string>();
  const set = (p: Partial<Form>) => setForm((f) => (f ? { ...f, ...p } : f));

  const blank = (): Form => ({ name: '', hosts: '', minRatio: '1', minSeedHours: '144', graceMinutes: '10', action: settings?.defaultCleanupAction ?? 'stop', enabled: true });

  async function save() {
    if (!form) return;
    setErr(undefined);
    try {
      await api(form.id ? `/api/rules/${form.id}` : '/api/rules', { method: form.id ? 'PUT' : 'POST', body: toBody(form) });
      setForm(null);
      await reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed');
    }
  }

  async function remove(r: Rule) {
    if (!confirm(`Delete rule “${r.name}”? Torrents it matched will no longer be managed.`)) return;
    await api(`/api/rules/${r.id}`, { method: 'DELETE' });
    await reload();
  }

  return (
    <>
      <PageHead title="Tracker rules">
        <button className="primary" onClick={() => { setForm(blank()); setErr(undefined); }}>Add rule</button>
      </PageHead>
      <ErrorNote error={error} />
      <p className="muted small">
        A torrent is eligible when it reaches the ratio <b>or</b> the seeding time. Torrents whose tracker matches no enabled rule are never touched; torrents matching several rules are blocked.
      </p>
      <div className="tablewrap">
        <table>
          <thead><tr>{['Name', 'Tracker hostnames', 'Min ratio', 'Min seed time', 'Extra grace', 'Action', 'Enabled', ''].map((h) => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>
            {data?.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td>
                <td>{r.hosts.join(', ')}</td>
                <td className="num">{ratio(r.minRatio)}</td>
                <td className="num">{duration(r.minSeedSeconds)}</td>
                <td className="num">{duration(r.graceSeconds)}</td>
                <td>{ACTION_LABEL[r.action]}</td>
                <td>{r.enabled ? 'Yes' : 'No'}</td>
                <td className="rowactions">
                  <button onClick={() => { setForm(toForm(r)); setErr(undefined); }}>Edit</button>
                  <button className="danger" onClick={() => void remove(r)}>Delete</button>
                </td>
              </tr>
            ))}
            {data?.length === 0 && <tr><td colSpan={8} className="empty">No rules yet. Without a rule, no torrent is ever modified.</td></tr>}
          </tbody>
        </table>
      </div>
      {form && (
        <section className="panel">
          <h3>{form.id ? `Edit ${form.name}` : 'Add rule'}</h3>
          <ErrorNote error={err} />
          <form className="grid" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <Field label="Display name"><input required value={form.name} onChange={(e) => set({ name: e.target.value })} /></Field>
            <Field label="Tracker hostnames" hint="Bare hostnames, comma-separated (e.g. tracker.example.org). Matched exactly."><input required value={form.hosts} onChange={(e) => set({ hosts: e.target.value })} /></Field>
            <Field label="Minimum ratio"><input required type="number" step="0.01" min="0.01" value={form.minRatio} onChange={(e) => set({ minRatio: e.target.value })} /></Field>
            <Field label="Minimum seeding time (hours)"><input required type="number" step="1" min="1" value={form.minSeedHours} onChange={(e) => set({ minSeedHours: e.target.value })} /></Field>
            <Field label="Additional grace (minutes)" hint="Extra wait after an announce has been observed, to let the tracker process it."><input type="number" min="0" value={form.graceMinutes} onChange={(e) => set({ graceMinutes: e.target.value })} /></Field>
            <Field label="Cleanup action">
              <select value={form.action} onChange={(e) => set({ action: e.target.value as CleanupAction })}>
                {(Object.keys(ACTION_LABEL) as CleanupAction[]).map((a) => <option key={a} value={a}>{ACTION_LABEL[a]}</option>)}
              </select>
            </Field>
            {form.action === 'remove_with_files' && (
              <p className="note error">
                Destructive. Files are only deleted if “Allow deleting downloaded files” is enabled in Settings and the client has an include category or tag
                (e.g. your Sonarr/Radarr post-import category), so unimported downloads are protected, unless that client has explicitly opted out of this requirement.
                {settings && !settings.allowDeleteFiles && ' It is currently disabled, so matching torrents will be blocked.'}
              </p>
            )}
            <label className="check"><input type="checkbox" checked={form.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Enabled</label>
            <div className="actions">
              <button type="submit" className="primary">Save</button>
              <button type="button" onClick={() => setForm(null)}>Cancel</button>
            </div>
          </form>
        </section>
      )}
    </>
  );
}
