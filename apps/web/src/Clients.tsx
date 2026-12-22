import { useState } from 'react';
import { api, type Client } from './api';
import { ErrorNote, Field, Health, PageHead } from './components';
import { ago, splitList } from './format';
import { usePoll } from './hooks';

interface Form {
  id?: number;
  name: string;
  url: string;
  username: string;
  password: string;
  authMode: 'password' | 'apiKey' | 'basic';
  apiKey: string;
  allowUnscopedDeletion: boolean;
  holdTag: string;
  enabled: boolean;
  includeCategories: string;
  excludeCategories: string;
  includeTags: string;
  excludeTags: string;
}

const blank: Form = { name: '', url: 'http://', username: '', password: '', authMode: 'apiKey', apiKey: '', allowUnscopedDeletion: false, holdTag: '', enabled: true, includeCategories: '', excludeCategories: '', includeTags: '', excludeTags: '' };

const toForm = (c: Client): Form => ({
  id: c.id, name: c.name, url: c.url, username: c.username, password: '', authMode: c.authMode, apiKey: '', allowUnscopedDeletion: c.allowUnscopedDeletion, holdTag: c.holdTag, enabled: c.enabled,
  includeCategories: c.includeCategories.join(', '), excludeCategories: c.excludeCategories.join(', '),
  includeTags: c.includeTags.join(', '), excludeTags: c.excludeTags.join(', '),
});

const toBody = (f: Form) => ({
  name: f.name, url: f.url, username: f.username, enabled: f.enabled, allowUnscopedDeletion: f.allowUnscopedDeletion, holdTag: f.holdTag.trim(),
  authMode: f.authMode,
  ...(f.authMode !== 'apiKey' && f.password ? { password: f.password } : {}),
  ...(f.authMode === 'apiKey' && f.apiKey ? { apiKey: f.apiKey } : {}),
  includeCategories: splitList(f.includeCategories), excludeCategories: splitList(f.excludeCategories),
  includeTags: splitList(f.includeTags), excludeTags: splitList(f.excludeTags),
});

export function ClientsPage() {
  const { data, error, reload } = usePoll<Client[]>('/api/clients', 5000);
  const [form, setForm] = useState<Form | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<Form>) => setForm((f) => (f ? { ...f, ...p } : f));

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setMsg(undefined);
    try {
      await fn();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Failed' });
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    run(async () => {
      if (!form) return;
      await api(form.id ? `/api/clients/${form.id}` : '/api/clients', { method: form.id ? 'PUT' : 'POST', body: toBody(form) });
      setForm(null);
      await reload();
    });

  const test = (body: object, label: string) =>
    run(async () => {
      const r = await api<{ ok: boolean; version?: string; apiVersion?: string; error?: string }>('/api/clients/test', { method: 'POST', body });
      setMsg({ ok: r.ok, text: r.ok ? `${label}: connected to qBittorrent ${r.version} (Web API ${r.apiVersion})` : `${label}: ${r.error}` });
    });

  const toggle = (c: Client) =>
    run(async () => {
      await api(`/api/clients/${c.id}`, { method: 'PUT', body: { ...toBody(toForm(c)), enabled: !c.enabled } });
      await reload();
    });

  const remove = (c: Client) =>
    run(async () => {
      if (!confirm(`Remove client “${c.name}”? Its lifecycle records are deleted; history is kept. Nothing is changed in qBittorrent.`)) return;
      await api(`/api/clients/${c.id}`, { method: 'DELETE' });
      await reload();
    });

  return (
    <>
      <PageHead title="Clients">
        <button className="primary" onClick={() => { setForm(blank); setMsg(undefined); }}>Add qBittorrent client</button>
      </PageHead>
      <ErrorNote error={error} />
      {msg && <p className={`note ${msg.ok ? 'ok' : 'error'}`} role="status">{msg.text}</p>}
      <div className="tablewrap">
        <table>
          <thead><tr>{['Name', 'URL', 'Status', 'Torrents', 'Last success', 'Filters', ''].map((h) => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>
            {data?.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td>{c.url}</td>
                <td>
                  <Health state={c.health.state} />
                  {c.health.lastError && <div className="error small">{c.health.lastError}</div>}
                  {c.health.failedTorrents > 0 && <div className="small muted">{c.health.failedTorrents} torrent(s) could not be evaluated</div>}
                </td>
                <td className="num">{c.health.torrentCount ?? '—'}</td>
                <td>{ago(c.health.lastSuccessAt)}</td>
                <td className="small">
                  {[['+cat', c.includeCategories], ['−cat', c.excludeCategories], ['+tag', c.includeTags], ['−tag', c.excludeTags]]
                    .filter(([, v]) => (v as string[]).length)
                    .map(([k, v]) => `${k}: ${(v as string[]).join(', ')}`)
                    .join(' · ') || '—'}
                </td>
                <td className="rowactions">
                  <button disabled={busy} onClick={() => test({ ...toBody(toForm(c)), id: c.id }, c.name)}>Test</button>
                  <button disabled={busy} onClick={() => { setForm(toForm(c)); setMsg(undefined); }}>Edit</button>
                  <button disabled={busy} onClick={() => toggle(c)}>{c.enabled ? 'Disable' : 'Enable'}</button>
                  <button disabled={busy} className="danger" onClick={() => remove(c)}>Remove</button>
                </td>
              </tr>
            ))}
            {data?.length === 0 && <tr><td colSpan={7} className="empty">No clients configured.</td></tr>}
          </tbody>
        </table>
      </div>
      {form && (
        <section className="panel">
          <h3>{form.id ? `Edit ${form.name}` : 'Add client'}</h3>
          <form className="grid" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <Field label="Display name"><input required value={form.name} onChange={(e) => set({ name: e.target.value })} /></Field>
            <Field label="Host URL" hint="Include any sub-path, e.g. https://host.example/qbittorrent. Use HTTPS for remote seedboxes."><input required value={form.url} onChange={(e) => set({ url: e.target.value })} /></Field>
            <Field label="Authentication">
              <select value={form.authMode} onChange={(e) => set({ authMode: e.target.value as Form['authMode'] })}>
                <option value="apiKey">API key (qBittorrent 5.2+)</option>
                <option value="password">Username and password</option>
                <option value="basic">HTTP Basic auth (reverse proxy)</option>
              </select>
            </Field>
            {form.authMode === 'apiKey' ? (
              <Field label="API key" hint={form.id ? 'Leave empty to keep the stored key. Keys are never shown.' : 'Create one in qBittorrent: Options → WebUI → API keys.'}>
                <input type="password" autoComplete="off" value={form.apiKey} onChange={(e) => set({ apiKey: e.target.value })} />
              </Field>
            ) : (
              <>
                {form.authMode === 'basic' && (
                  <p className="note">For seedboxes where a web server (nginx) in front of qBittorrent asks for a username and password. These are sent with every request; if qBittorrent also requires its own login, the same credentials are used for it.</p>
                )}
                <Field label="Username"><input autoComplete="off" value={form.username} onChange={(e) => set({ username: e.target.value })} /></Field>
                <Field label="Password" hint={form.id ? 'Leave empty to keep the stored password. Passwords are never shown.' : undefined}>
                  <input type="password" autoComplete="new-password" value={form.password} onChange={(e) => set({ password: e.target.value })} />
                </Field>
              </>
            )}
            <Field label="Only these categories" hint="Comma-separated. Empty = all."><input value={form.includeCategories} onChange={(e) => set({ includeCategories: e.target.value })} /></Field>
            <Field label="Exclude categories"><input value={form.excludeCategories} onChange={(e) => set({ excludeCategories: e.target.value })} /></Field>
            <Field label="Only these tags"><input value={form.includeTags} onChange={(e) => set({ includeTags: e.target.value })} /></Field>
            <Field label="Exclude tags"><input value={form.excludeTags} onChange={(e) => set({ excludeTags: e.target.value })} /></Field>
            <Field
              label="Hold tag (for torrents added paused)"
              hint="Optional. Have autobrr add torrents paused with this tag (e.g. announcarr-hold). Announcarr then starts each one within ~10 seconds and removes the tag, or removes it instead if a tripped disk space guard covers it, before it ever contacts the tracker. While dry-run is on, held torrents stay paused."
            >
              <input value={form.holdTag} onChange={(e) => set({ holdTag: e.target.value })} placeholder="announcarr-hold" />
            </Field>
            <label className="check wide danger-zone">
              <input type="checkbox" checked={form.allowUnscopedDeletion} onChange={(e) => set({ allowUnscopedDeletion: e.target.checked })} /> Allow file deletion without an include category or tag
              <small>Off by default. Normally file deletion needs this client to be limited to an include category/tag (e.g. a Sonarr/Radarr post-import category) so nothing un-imported is deleted. Turn this on only if nothing needs to import or copy these files first. It still requires “Allow deleting downloaded files” in Settings and a rule using that action.</small>
            </label>
            <label className="check"><input type="checkbox" checked={form.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> Enabled</label>
            <div className="actions">
              <button type="submit" className="primary" disabled={busy}>Save</button>
              <button type="button" disabled={busy} onClick={() => void test({ ...toBody(form), ...(form.id ? { id: form.id } : {}) }, 'Test')}>Test connection</button>
              <button type="button" onClick={() => setForm(null)}>Cancel</button>
            </div>
          </form>
        </section>
      )}
    </>
  );
}
