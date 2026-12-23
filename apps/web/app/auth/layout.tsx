import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { NextIntlClientProvider } from 'next-intl';
import { routing } from '@/i18n/routing';

type Locale = (typeof routing.locales)[number];

/**
 * Stránky pod /auth (autorizace `ais login`) leží mimo `[locale]`, takže je
 * neobaluje jeho layout – a kořenový layout vrací jen `children`. Bez tohoto
 * layoutu se stránka renderovala bez `<html>` a `<body>`.
 *
 * Jazyk se bere z cookie `NEXT_LOCALE` (nastavuje ji přepínač jazyka i next-intl),
 * jinak výchozí jazyk aplikace.
 */
async function resolveLocale(): Promise<Locale> {
  const cookieLocale = (await cookies()).get('NEXT_LOCALE')?.value;
  return (routing.locales as readonly string[]).includes(cookieLocale ?? '')
    ? (cookieLocale as Locale)
    : routing.defaultLocale;
}

async function loadCliAuthMessages(locale: Locale): Promise<{ cliAuth: Record<string, string> }> {
  const messages = (await import(`../../messages/${locale}.json`)).default as {
    cliAuth: Record<string, string>;
  };
  // Klientovi jen texty této stránky, ne celý slovník.
  return { cliAuth: messages.cliAuth };
}

export async function generateMetadata(): Promise<Metadata> {
  const { cliAuth } = await loadCliAuthMessages(await resolveLocale());
  return {
    title: `${cliAuth.title} – AiSedlacek`,
    robots: { index: false, follow: false },
  };
}

export default async function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}): Promise<React.ReactElement> {
  const locale = await resolveLocale();
  const messages = await loadCliAuthMessages(locale);

  return (
    <html lang={locale}>
      <body className="bg-gray-50 text-slate-900">
        <NextIntlClientProvider locale={locale} messages={messages}>
          {children}
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
