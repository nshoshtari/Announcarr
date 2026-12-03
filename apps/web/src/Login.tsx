import { useState } from 'react';
import { api } from './api';
import { ErrorNote, Field } from './components';

export function LoginPage({ setupRequired, onDone }: { setupRequired: boolean; onDone: () => void }) {
  const [f, setF] = useState({ username: '', password: '', token: '' });
  const [err, setErr] = useState<string>();

  async function submit() {
    setErr(undefined);
    try {
      if (setupRequired) await api('/api/auth/setup', { method: 'POST', body: f });
      await api('/api/auth/login', { method: 'POST', body: { username: f.username, password: f.password } });
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed');
    }
  }

  return (
    <main className="login">
      <h1>Announcarr</h1>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <h3>{setupRequired ? 'Create the administrator account' : 'Sign in'}</h3>
        {setupRequired && (
          <Field label="Setup token" hint="Printed in the container log when Announcarr started.">
            <input required value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} autoComplete="off" />
          </Field>
        )}
        <Field label="Username"><input required autoFocus value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} autoComplete="username" /></Field>
        <Field label="Password" hint={setupRequired ? 'At least 10 characters.' : undefined}>
          <input required type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete={setupRequired ? 'new-password' : 'current-password'} />
        </Field>
        <ErrorNote error={err} />
        <button className="primary" type="submit">{setupRequired ? 'Create account' : 'Sign in'}</button>
      </form>
    </main>
  );
}
