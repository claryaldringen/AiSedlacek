'use client';

import { useSearchParams } from 'next/navigation';
import { useState, Suspense } from 'react';
import { useTranslations } from 'next-intl';
import { buildCliCallbackUrl, parseCliRedirect, parseCodeChallenge } from './redirect';

function CliAuthContent(): React.ReactElement {
  const t = useTranslations('cliAuth');
  const searchParams = useSearchParams();
  const state = searchParams.get('state');
  const redirect = searchParams.get('redirect');
  // Jen http: na loopback s explicitním portem a cestou /callback (SEC-5).
  const redirectUrl = parseCliRedirect(redirect);
  // CLI posílá PKCE výzvu – na loopback jde jen jednorázový kód, token si CLI
  // vyzvedne POSTem a v URL ani v historii prohlížeče nikdy není. Starší CLI
  // (≤ 0.2.0, bez výzvy) se už nepřihlásí – stránka ho vyzve k aktualizaci.
  const pkce = parseCodeChallenge(
    searchParams.get('code_challenge'),
    searchParams.get('code_challenge_method'),
  );
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');

  async function handleAuthorize(): Promise<void> {
    // Kód/token se vydává až po validaci – na neověřenou adresu se nikdy nepřesměruje.
    if (!state || !redirectUrl || pkce.kind !== 'pkce') return;
    setStatus('loading');
    try {
      const res = await fetch('/api/auth/cli/code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ codeChallenge: pkce.challenge }),
      });
      if (!res.ok) throw new Error('Code creation failed');
      const { code } = (await res.json()) as { code: string };
      // V adrese callbacku (a tedy i v historii prohlížeče) je jen jednorázový,
      // krátce platný kód, bez PKCE ověřovače z CLI nepoužitelný.
      window.location.href = buildCliCallbackUrl(redirectUrl, code, state);
      setStatus('done');
    } catch {
      setStatus('error');
    }
  }

  if (!state || !redirect || pkce.kind === 'invalid') {
    return <div className="p-8 text-center">{t('invalidRequest')}</div>;
  }

  if (!redirectUrl) {
    return <div className="p-8 text-center text-red-600">{t('invalidRedirect')}</div>;
  }

  if (pkce.kind === 'outdated') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <div className="mx-4 w-full max-w-md rounded-lg bg-white p-8 shadow-md">
          <h1 className="mb-4 text-xl font-bold">{t('outdatedTitle')}</h1>
          <p className="text-gray-700" role="alert">
            {t.rich('outdatedCli', { code: (chunks) => <code>{chunks}</code> })}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-50">
      <div className="mx-4 w-full max-w-md rounded-lg bg-white p-8 shadow-md">
        <h1 className="mb-4 text-xl font-bold">{t('title')}</h1>
        <p className="mb-4 text-gray-600">
          {t.rich('request', { strong: (chunks) => <strong>{chunks}</strong> })}
        </p>
        <p className="mb-6 text-sm text-gray-600">
          {t.rich('tokenTarget', {
            host: redirectUrl.host,
            strong: (chunks) => <strong>{chunks}</strong>,
            code: (chunks) => <code>{chunks}</code>,
          })}
        </p>

        {status === 'error' && (
          <p className="mb-4 text-red-600" role="alert">
            {t('error')}
          </p>
        )}

        <button
          onClick={handleAuthorize}
          disabled={status === 'loading' || status === 'done'}
          className="w-full rounded bg-blue-600 px-4 py-2 text-white hover:bg-blue-700 disabled:opacity-50"
        >
          {status === 'loading' ? t('authorizing') : t('authorize')}
        </button>
      </div>
    </div>
  );
}

export default function CliAuthPage(): React.ReactElement {
  return (
    <Suspense fallback={<div className="p-8 text-center">…</div>}>
      <CliAuthContent />
    </Suspense>
  );
}
