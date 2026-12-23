import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { getTranslations, getLocale } from 'next-intl/server';
import { prisma } from '@/lib/infrastructure/db';
import { getBaseUrl } from '@/lib/base-url';
import { pageDisplayName } from '@/lib/page-display-name';
import { PublicPageLayout } from '@/components/PublicPageLayout';
import { NavArrow } from '@/components/NavArrow';

type Props = { params: Promise<{ slug: string; pageId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, pageId } = await params;
  const t = await getTranslations('view');

  const ps = await prisma.publicSlug.findUnique({ where: { slug } });
  if (!ps || ps.targetType !== 'collection') return { title: t('notFound') };

  const [page, collection] = await Promise.all([
    prisma.page.findUnique({
      where: { id: pageId },
      select: { displayName: true, filename: true, collectionId: true, status: true },
    }),
    prisma.collection.findUnique({ where: { id: ps.targetId }, select: { isPublic: true } }),
  ]);
  // Archivovaná stránka vrací 404 (viz níže) – titulek nesmí prozradit její název.
  // Totéž platí pro svazek, který už není veřejný.
  if (
    !collection?.isPublic ||
    !page ||
    page.collectionId !== ps.targetId ||
    page.status === 'archived'
  ) {
    return { title: t('notFound') };
  }

  const [locale, td] = await Promise.all([getLocale(), getTranslations('document')]);
  // Přípona „– AiSedlacek“ je v šabloně layoutu.
  return {
    title: pageDisplayName(page, td('document')),
    alternates: {
      canonical: `${getBaseUrl()}/${locale}/view/${encodeURIComponent(slug)}/${encodeURIComponent(pageId)}`,
    },
  };
}

export default async function PublicCollectionPageView({
  params,
}: Props): Promise<React.JSX.Element> {
  const { slug, pageId } = await params;
  const t = await getTranslations('common');
  const td = await getTranslations('document');

  const ps = await prisma.publicSlug.findUnique({ where: { slug } });
  if (!ps || ps.targetType !== 'collection') notFound();

  const collection = await prisma.collection.findUnique({
    where: { id: ps.targetId },
    select: { id: true, name: true, isPublic: true },
  });
  if (!collection || !collection.isPublic) notFound();

  const allPages = await prisma.page.findMany({
    where: { collectionId: collection.id, status: { not: 'archived' } },
    orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, displayName: true, filename: true, order: true },
  });

  const currentIndex = allPages.findIndex((p) => p.id === pageId);
  if (currentIndex === -1) notFound();

  const page = await prisma.page.findUnique({
    where: { id: pageId },
    select: {
      displayName: true,
      filename: true,
      imageUrl: true,
      collectionId: true,
      document: {
        // Jen zobrazovaná pole – `rawResponse` (výstup celé dávky) se z DB netahá.
        select: {
          transcription: true,
          detectedLanguage: true,
          context: true,
          translations: {
            select: { language: true, text: true, context: true, glossaryJson: true },
          },
          glossary: { select: { term: true, definition: true } },
        },
      },
    },
  });

  if (!page || page.collectionId !== collection.id) notFound();

  const displayName = pageDisplayName(page, td('document'));

  const prevPage = currentIndex > 0 ? allPages[currentIndex - 1] : null;
  const nextPage = currentIndex < allPages.length - 1 ? allPages[currentIndex + 1] : null;

  // Dokument se ukáže vždy: chybí-li překlad do jazyka UI, PublicResultViewer
  // použije první dostupný – stejně jako veřejný odkaz na jedinou stránku.
  return (
    <PublicPageLayout
      backHref={`/view/${slug}`}
      backLabel={collection.name}
      title={displayName}
      imageUrl={page.imageUrl}
      document={page.document}
      navigation={
        <>
          <NavArrow
            href={prevPage ? `/view/${slug}/${prevPage.id}` : null}
            title={prevPage ? pageDisplayName(prevPage, t('previous')) : t('previous')}
            direction="prev"
          />
          <span className="min-w-[4rem] text-center font-serif text-xs text-[#a08060]">
            {currentIndex + 1} / {allPages.length}
          </span>
          <NavArrow
            href={nextPage ? `/view/${slug}/${nextPage.id}` : null}
            title={nextPage ? pageDisplayName(nextPage, t('next')) : t('next')}
            direction="next"
          />
        </>
      }
    />
  );
}
