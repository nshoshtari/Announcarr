import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './api';
import { ActivityPage } from './Activity';
import { ClientsPage } from './Clients';
import { HistoryPage } from './History';
import { MetricsPage } from './Metrics';
import { LoginPage } from './Login';
import { RulesPage } from './Rules';
import { SettingsPage } from './SettingsPage';
import './style.css';

const PAGES = { activity: 'Activity', history: 'History', metrics: 'Metrics', clients: 'Clients', rules: 'Rules', settings: 'Settings' } as const;
type Page = keyof typeof PAGES;
interface AuthStatus { authDisabled: boolean; setupRequired: boolean; authenticated: boolean }

const pageFromHash = (): Page => {
  const h = window.location.hash.replace('#/', '');
  return h in PAGES ? (h as Page) : 'activity';
};

function readTheme(): string {
  try {
    return localStorage.getItem('announcarr-theme') ?? 'dark';
  } catch {
    return 'dark';
  }
}

function App() {
  const [auth, setAuth] = useState<AuthStatus>();
  const [page, setPage] = useState<Page>(pageFromHash());
  const [theme, setTheme] = useState(readTheme());
  const [dryRun, setDryRun] = useState<boolean>();

  const refreshAuth = useCallback(() => void api<AuthStatus>('/api/auth/status').then(setAuth).catch(() => undefined), []);
  useEffect(() => {
    refreshAuth();
    const onHash = () => setPage(pageFromHash());
    window.addEventListener('hashchange', onHash);
    window.addEventListener('announcarr:unauthorized', refreshAuth);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('announcarr:unauthorized', refreshAuth);
    };
  }, [refreshAuth]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('announcarr-theme', theme); } catch { /* storage unavailable */ }
  }, [theme]);

  const signedIn = auth?.authenticated;
  useEffect(() => {
    if (!signedIn) return;
    const load = () => void api<{ dryRun: boolean }>('/api/status').then((s) => setDryRun(s.dryRun)).catch(() => undefined);
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [signedIn]);

  if (!auth) return <main className="login"><p className="muted">Loading…</p></main>;
  if (!auth.authenticated) return <LoginPage setupRequired={auth.setupRequired} onDone={refreshAuth} />;

  return (
    <div className="app">
      <header>
        <strong className="brand">Announcarr</strong>
        <nav>
          {(Object.keys(PAGES) as Page[]).map((p) => (
            <a key={p} href={`#/${p}`} className={p === page ? 'active' : ''}>{PAGES[p]}</a>
          ))}
        </nav>
        <span className="spacer" />
        {dryRun !== undefined && <span className={`badge ${dryRun ? 'mode-dry' : 'mode-live'}`}>{dryRun ? 'DRY RUN' : 'LIVE'}</span>}
        <button onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? 'Light' : 'Dark'}</button>
        {!auth.authDisabled && <button onClick={() => void api('/api/auth/logout', { method: 'POST' }).then(refreshAuth)}>Sign out</button>}
      </header>
      <main>
        {page === 'activity' && <ActivityPage />}
        {page === 'history' && <HistoryPage />}
        {page === 'metrics' && <MetricsPage />}
        {page === 'clients' && <ClientsPage />}
        {page === 'rules' && <RulesPage />}
        {page === 'settings' && <SettingsPage />}
      </main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
