import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';

export default function NotFound(): React.ReactElement {
  const t = useTranslations('errors');

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f0e6d0] px-4">
      <div className="w-full max-w-lg rounded-lg border border-[#c9b99a] bg-[#faf4e8] p-8 text-center shadow-lg">
        <h1 className="mb-4 font-serif text-3xl font-bold text-[#8b1a1a]">{t('notFound')}</h1>
        <p className="mb-6 font-serif text-[#3d2b1f]">{t('notFoundDescription')}</p>
        <Link
          href="/"
          className="inline-block rounded-md bg-[#8b1a1a] px-6 py-2 font-serif text-white transition-colors hover:bg-[#6d1515]"
        >
          {t('backToHome')}
        </Link>
      </div>
    </div>
  );
}
