import { apiUrl, assertBackend, NO_BACKEND } from '../api/client';
import { useEffect, useState } from 'react';
import { t } from '../i18n';
import { Button, Input } from '../components/ui';

export default function LoginPage() {
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');

  // Tell the user right away when there is no server behind this page.
  useEffect(() => {
    fetch(apiUrl('/health'))
      .then((res) => assertBackend(res))
      .catch(() => setErr(NO_BACKEND));
  }, []);

  const submit = async () => {
    try {
      const res = await fetch(apiUrl('/auth/login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ password }),
      }).catch(() => {
        throw new Error(NO_BACKEND);
      });
      assertBackend(res);
      if (!res.ok) {
        const b = await res.json().catch(() => ({}));
        if (res.status === 429) throw new Error(`Too many attempts. Try again in ${Math.ceil((b.retryAfter ?? 900) / 60)} min.`);
        throw new Error(b.error ?? 'login failed');
      }
      // full reload so the app re-checks the session
      window.location.href = '/chat';
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
      <div style={{ width: 320, maxWidth: 'calc(100vw - 24px)', padding: 24, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--panel)' }}>
        <h2 style={{ marginTop: 0, color: 'var(--text-strong)' }}>{t('login.title')}</h2>
        <Input type="password" placeholder={t('login.password')} value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
        {err && <div style={{ color: 'var(--danger)', fontSize: 13, marginTop: 8 }}>{err}</div>}
        <div style={{ marginTop: 16 }}>
          <Button onClick={submit} style={{ width: '100%' }}>{t('login.submit')}</Button>
        </div>
      </div>
    </div>
  );
}
