import type { MetadataRoute } from 'next';
import { prisma } from '@/lib/infrastructure/db';
import { routing } from '@/i18n/routing';
import { getBaseUrl } from '@/lib/base-url';

// Bez toho je sitemap statický soubor z buildu – nově zveřejněné svazky by se
// do něj dostaly až s dalším nasazením (a při buildu bez DB vůbec).
export const revalidate = 3600;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = getBaseUrl();

  const entries: MetadataRoute.Sitemap = routing.locales.map((locale) => ({
    url: `${baseUrl}/${locale}`,
    lastModified: new Date(),
    changeFrequency: 'weekly',
    priority: 1,
  }));

  try {
    // Jen svazky, které jsou právě veřejné – záznam slugu může přežít zrušení sdílení.
    const collections = await prisma.collection.findMany({
      where: { isPublic: true, slug: { not: null } },
      select: { slug: true, updatedAt: true },
    });

    for (const collection of collections) {
      if (!collection.slug) continue;
      for (const locale of routing.locales) {
        entries.push({
          url: `${baseUrl}/${locale}/view/${encodeURIComponent(collection.slug)}`,
          lastModified: collection.updatedAt,
          changeFrequency: 'monthly',
          priority: 0.8,
        });
      }
    }
  } catch {
    // DB not available during build
  }

  return entries;
}
