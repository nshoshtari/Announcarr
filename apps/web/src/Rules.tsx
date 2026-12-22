import { useState } from 'react';
import { api, type CleanupAction, type Client, type Rule, type Settings } from './api';
import { ErrorNote, Field, PageHead } from './components';
import { ACTION_LABEL, bytes, duration, ratio, splitList } from './format';
import { usePoll } from './hooks';

interface Form {
  id?: number;
  clientId: string;
  name: string;
  hosts: string;
  minRatio: string;
  minSeedHours: string;
  graceMinutes: string;
  hardLimitHours: string;
  diskGuardGiB: string;
  action: CleanupAction;
  enabled: boolean;
}

const toForm = (r: Rule): Form => ({
  id: r.id, clientId: String(r.clientId), name: r.name, hosts: r.hosts.join(', '), minRatio: String(r.minRatio), minSeedHours: String(r.minSeedSeconds / 3600),
  graceMinutes: String(r.graceSeconds / 60), hardLimitHours: r.hardLimitSeconds === null ? '' : String(r.hardLimitSeconds / 3600), diskGuardGiB: r.diskGuardBytes === null ? '' : String(r.diskGuardBytes / 1024 ** 3), action: r.action, enabled: r.enabled,
});

const toBody = (f: Form) => ({
  clientId: Number(f.clientId),
  name: f.name,
  hosts: splitList(f.hosts.replace(/\s+/g, ',')),
  minRatio: Number(f.minRatio),
  minSeedSeconds: Math.round(Number(f.minSeedHours) * 3600),
  graceSeconds: Math.round(Number(f.graceMinutes) * 60),
  hardLimitSeconds: f.hardLimitHours.trim() === '' ? null : Math.round(Number(f.hardLimitHours) * 3600),
  diskGuardBytes: f.diskGuardGiB.trim() === '' ? null : Math.round(Number(f.diskGuardGiB) * 1024 ** 3),
  action: f.action,
  enabled: f.enabled,
});

export function RulesPage() {
  const { data, error, reload } = usePoll<Rule[]>('/api/rules', 0);
  const { data: settings } = usePoll<Settings>('/api/settings', 0);
  const { data: clients } = usePoll<Client[]>('/api/clients', 0);
  const clientName = (id: number) => clients?.find((c) => c.id === id)?.name ?? `#${id}`;
  const [form, setForm] = useState<Form | null>(null);
  const [err, setErr] = useState<string>();
  const set = (p: Partial<Form>) => setForm((f) => (f ? { ...f, ...p } : f));

  const blank = (): Form => ({ clientId: clients?.[0] ? String(clients[0].id) : '', name: '', hosts: '', minRatio: '1', minSeedHours: '144', graceMinutes: '10', hardLimitHours: '', diskGuardGiB: '', action: settings?.defaultCleanupAction ?? 'stop', enabled: true });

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
      <PageHead title="Rules">
        <button className="primary" disabled={!clients?.length} title={clients?.length ? undefined : 'Add a client first'} onClick={() => { setForm(blank()); setErr(undefined); }}>Add rule</button>
      </PageHead>
      <ErrorNote error={error} />
      <p className="muted small">
        Each rule belongs to one client and lists the trackers it covers. A torrent is eligible when it reaches the ratio <b>or</b> the seeding time.
        Torrents whose tracker matches no enabled rule on their client are never touched; torrents matching several rules on the same client are blocked.
      </p>
      {clients?.length === 0 && <p className="note">Add a client first. Rules are defined per client.</p>}
      <div className="tablewrap">
        <table>
          <thead><tr>{['Client', 'Name', 'Trackers', 'Min ratio', 'Min seed time', 'Extra grace', 'Hard limit', 'Disk guard', 'Action', 'Enabled', ''].map((h) => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>
            {data?.map((r) => (
              <tr key={r.id}>
                <td>{clientName(r.clientId)}</td>
                <td>{r.name}</td>
                <td>{r.hosts.join(', ')}</td>
                <td className="num">{ratio(r.minRatio)}</td>
                <td className="num">{duration(r.minSeedSeconds)}</td>
                <td className="num">{duration(r.graceSeconds)}</td>
                <td className="num">{r.hardLimitSeconds === null ? '—' : duration(r.hardLimitSeconds)}</td>
                <td className="num">{r.diskGuardBytes === null ? '—' : `< ${bytes(r.diskGuardBytes)} free`}</td>
                <td>{ACTION_LABEL[r.action]}</td>
                <td>{r.enabled ? 'Yes' : 'No'}</td>
                <td className="rowactions">
                  <button onClick={() => { setForm(toForm(r)); setErr(undefined); }}>Edit</button>
                  <button className="danger" onClick={() => void remove(r)}>Delete</button>
                </td>
              </tr>
            ))}
            {data?.length === 0 && <tr><td colSpan={11} className="empty">No rules yet. Without a rule, no torrent is ever modified.</td></tr>}
          </tbody>
        </table>
      </div>
      {form && (
        <section className="panel">
          <h3>{form.id ? `Edit ${form.name}` : 'Add rule'}</h3>
          <ErrorNote error={err} />
          <form className="grid" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <Field label="Client" hint="This rule only applies to this client's torrents.">
              <select required value={form.clientId} onChange={(e) => set({ clientId: e.target.value })}>
                {clients?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
            <Field label="Display name"><input required value={form.name} onChange={(e) => set({ name: e.target.value })} /></Field>
            <Field label="Trackers" hint="Bare hostnames, comma-separated (e.g. tracker.example.org). Matched exactly."><input required value={form.hosts} onChange={(e) => set({ hosts: e.target.value })} /></Field>
            <Field label="Minimum ratio"><input required type="number" step="0.01" min="0.01" value={form.minRatio} onChange={(e) => set({ minRatio: e.target.value })} /></Field>
            <Field label="Minimum seeding time (hours)"><input required type="number" step="1" min="1" value={form.minSeedHours} onChange={(e) => set({ minSeedHours: e.target.value })} /></Field>
            <Field label="Additional grace (minutes)" hint="Extra wait after an announce has been observed, to let the tracker process it."><input type="number" min="0" value={form.graceMinutes} onChange={(e) => set({ graceMinutes: e.target.value })} /></Field>
            <Field label="Hard limit (hours, optional)" hint="Leave blank to disable. Once a torrent has seeded this long it is removed WITH its files, without waiting for an announce. Must be longer than the minimum seeding time.">
              <input type="number" step="1" min="1" value={form.hardLimitHours} onChange={(e) => set({ hardLimitHours: e.target.value })} />
            </Field>
            {form.hardLimitHours.trim() !== '' && (
              <p className="note error">
                Destructive, and it ignores announce evidence, so it can cause a Hit and Run if your tracker needs more than this. It still obeys dry-run and the file-deletion
                safeguards: “Allow deleting downloaded files” in Settings and an include category or tag on the client (or its opt-out).
                {settings && !settings.allowDeleteFiles && ' File deletion is currently disabled, so matching torrents will be blocked.'}
              </p>
            )}
            <Field label="Disk space guard (GiB free, optional)" hint="Leave blank to disable. While the client has less free space than this, torrents added paused with the client's hold tag that match this rule are removed (with files) instead of being started. It releases once free space is 10% above this.">
              <input type="number" step="1" min="1" value={form.diskGuardGiB} onChange={(e) => set({ diskGuardGiB: e.target.value })} />
            </Field>
            {form.diskGuardGiB.trim() !== '' && (
              <p className="note error">
                Only affects torrents that were added <b>paused</b> and carry the client's <b>hold tag</b> (set in Clients → Edit, e.g. from autobrr); started downloads are never removed.
                {clients?.find((c) => String(c.id) === form.clientId)?.holdTag === '' && ' This client has no hold tag yet, so the guard will do nothing until you set one.'}
                {' '}It obeys dry-run (held torrents stay paused while dry-run is on) and needs “Allow deleting downloaded files” in Settings.
                {settings && !settings.allowDeleteFiles && ' File deletion is currently disabled, so held torrents would stay paused while the guard is tripped.'}
              </p>
            )}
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
