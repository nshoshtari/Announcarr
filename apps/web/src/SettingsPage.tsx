import { useEffect, useState } from 'react';
import { api, type Settings, type Status } from './api';
import { ErrorNote, Field, Health, PageHead } from './components';
import { ACTION_LABEL, ago, duration } from './format';
import { usePoll } from './hooks';

export function SettingsPage() {
  const { data, error } = usePoll<Settings>('/api/settings', 0);
  const { data: status } = usePoll<Status>('/api/status', 5000);
  const [form, setForm] = useState<Settings>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '' });
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string }>();

  useEffect(() => { if (data && !form) setForm(data); }, [data, form]);
  const set = (p: Partial<Settings>) => setForm((f) => (f ? { ...f, ...p } : f));

  async function save() {
    if (!form) return;
    try {
      setForm(await api<Settings>('/api/settings', { method: 'PUT', body: form }));
      setMsg({ ok: true, text: 'Saved.' });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Failed' });
    }
  }

  async function changePassword() {
    try {
      await api('/api/auth/password', { method: 'POST', body: pw });
      setPw({ currentPassword: '', newPassword: '' });
      setPwMsg({ ok: true, text: 'Password changed. Other sessions were signed out.' });
    } catch (e) {
      setPwMsg({ ok: false, text: e instanceof Error ? e.message : 'Failed' });
    }
  }

  return (
    <>
      <PageHead title="Settings" />
      <ErrorNote error={error} />
      {form && (
        <section className="panel">
          <h3>General</h3>
          <form className="grid" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <label className="check wide">
              <input type="checkbox" checked={form.dryRun} onChange={(e) => set({ dryRun: e.target.checked })} /> Dry-run mode (recommended until you have verified the decisions in History)
              <small>When on, Announcarr records what it would do but never stops or removes anything.</small>
            </label>
            <Field label="Polling interval (seconds)" hint="Minimum 15. Shorter intervals observe announces more precisely."><input type="number" min={15} max={3600} value={form.pollIntervalSeconds} onChange={(e) => set({ pollIntervalSeconds: Number(e.target.value) })} /></Field>
            <Field label="Default cleanup action" hint="Pre-selected when creating a rule."><select value={form.defaultCleanupAction} onChange={(e) => set({ defaultCleanupAction: e.target.value as Settings['defaultCleanupAction'] })}>{Object.entries(ACTION_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
            <Field label="Log level"><select value={form.logLevel} onChange={(e) => set({ logLevel: e.target.value })}>{['error', 'warn', 'info', 'debug', 'trace'].map((l) => <option key={l}>{l}</option>)}</select></Field>
            <Field label="History retention (days)" hint="0 keeps history forever."><input type="number" min={0} value={form.historyRetentionDays} onChange={(e) => set({ historyRetentionDays: Number(e.target.value) })} /></Field>
            <label className="check wide danger-zone">
              <input type="checkbox" checked={form.allowDeleteFiles} onChange={(e) => set({ allowDeleteFiles: e.target.checked })} /> Allow deleting downloaded files
              <small>Off by default. Required before any rule using “remove torrent and delete files” can act. Deleted files cannot be recovered, and hardlinks held by Sonarr/Radarr keep their copy only if the import already happened.</small>
            </label>
            <div className="actions">
              <button type="submit" className="primary">Save settings</button>
              {msg && <span className={msg.ok ? 'ok' : 'error'}>{msg.text}</span>}
            </div>
          </form>
        </section>
      )}
      {status && !status.authDisabled && (
        <section className="panel">
          <h3>Authentication</h3>
          <form className="grid" onSubmit={(e) => { e.preventDefault(); void changePassword(); }}>
            <Field label="Current password"><input type="password" autoComplete="current-password" value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} /></Field>
            <Field label="New password" hint="At least 10 characters."><input type="password" autoComplete="new-password" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} /></Field>
            <div className="actions">
              <button type="submit">Change password</button>
              {pwMsg && <span className={pwMsg.ok ? 'ok' : 'error'}>{pwMsg.text}</span>}
            </div>
          </form>
        </section>
      )}
      {status?.authDisabled && <p className="note error">Authentication is disabled by the deployment (ANNOUNCARR_AUTH_DISABLED). Only run Announcarr behind a trusted authenticating reverse proxy.</p>}
      <section className="panel">
        <h3>About &amp; status</h3>
        {status ? (
          <dl className="kv">
            <dt>Version</dt><dd>{status.version} (Node {status.node})</dd>
            <dt>Status</dt><dd>{status.health === 'ok' ? 'Operational' : 'Polling appears stalled'}; up {duration(status.uptimeSeconds)}</dd>
            <dt>Last poll</dt><dd>{ago(status.lastPollCompletedAt)}{status.lastPollError && <span className="error"> — {status.lastPollError}</span>}</dd>
            <dt>Mode</dt><dd>{status.dryRun ? 'Dry run' : 'Live'}</dd>
            <dt>Clients</dt>
            <dd>{status.clients.length === 0 ? 'None configured' : status.clients.map((c) => <div key={c.id}><Health state={c.state} /> {c.name}{c.lastError && <span className="error"> — {c.lastError}</span>}</div>)}</dd>
          </dl>
        ) : 'Loading…'}
      </section>
    </>
  );
}
