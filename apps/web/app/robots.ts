import type { MetadataRoute } from 'next';
import { routing } from '@/i18n/routing';
import { getBaseUrl } from '@/lib/base-url';

// Adresa sitemapy se čte z prostředí při požadavku, ne při buildu.
export const dynamic = 'force-dynamic';

/** Neveřejné části aplikace (cesty za prefixem jazyka). */
const PRIVATE_PATHS = [
  '/workspace',
  '/login',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: '/',
      disallow: [
        '/api/',
        '/auth/',
        // Stránky žijí pod prefixem jazyka (/en/workspace, /cs/login) – vzory bez
        // něj jim neodpovídaly. Bez prefixu jen pro přesměrování z /workspace apod.
        ...PRIVATE_PATHS,
        ...routing.locales.flatMap((locale) => PRIVATE_PATHS.map((path) => `/${locale}${path}`)),
      ],
    },
    sitemap: `${getBaseUrl()}/sitemap.xml`,
  };
}
