'use client';

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}): React.ReactElement {
  const t = useTranslations('errors');

  // Text chyby se uživateli neukazuje (interní detaily, v produkci navíc jen
  // obecná hláška Next.js) – zůstává v konzoli pro diagnostiku.
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f0e6d0] px-4">
      <div className="w-full max-w-lg rounded-lg border border-[#c9b99a] bg-[#faf4e8] p-8 text-center shadow-lg">
        <h1 className="mb-4 font-serif text-3xl font-bold text-[#8b1a1a]">
          {t('unexpectedError')}
        </h1>
        <p className="mb-6 font-serif text-[#3d2b1f]">{t('unexpectedErrorDescription')}</p>
        <div className="flex flex-col items-center gap-3">
          <button
            onClick={reset}
            className="rounded-md bg-[#8b1a1a] px-6 py-2 font-serif text-white transition-colors hover:bg-[#6d1515]"
          >
            {t('tryAgain')}
          </button>
          {/* Záměrně <a>: po chybě plné načtení, ne klientská navigace */}
          <a href="/" className="font-serif text-sm text-[#3d2b1f] underline hover:text-[#8b1a1a]">
            {t('backToHome')}
          </a>
        </div>
      </div>
    </div>
  );
}
