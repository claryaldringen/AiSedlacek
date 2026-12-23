import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/infrastructure/db';
import { generateUniqueSlug, validateSlug } from '@/lib/infrastructure/slugify';
import { resolveUserId } from '@/lib/infrastructure/auth-utils';
import { PUBLIC_WORKSPACE_ID } from '@/lib/infrastructure/workspace';
import { getApiTranslations } from '@/lib/infrastructure/api-locale';
import { canReadCollection } from '@/lib/infrastructure/authz';
import { invalidatePublicCollections } from '@/lib/public-collections';
import {
  isCollectionVersionCollision,
  withCollectionVersionRetry,
  writeCollectionContext,
} from '@/lib/infrastructure/collection-versioning';

type RouteContext = { params: Promise<{ id: string }> };

// Datace rukopisu – záporné roky = př. n. l.
const MIN_YEAR = -3000;
const MAX_YEAR = 3000;

// Strop délky ručně uloženého kontextu (stejný jako u textů v chatu a retranslaci).
// Každá změna ukládá předchozí text do historie verzí – bez stropu by šlo
// opakovaným ukládáním obřího textu nafouknout tabulku CollectionVersion.
const MAX_CONTEXT_CHARS = 100_000;

export async function GET(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await resolveUserId(request);
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id } = await params;

  const collection = await prisma.collection.findUnique({
    where: { id },
    include: {
      pages: {
        where: { status: { not: 'archived' } },
        orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
        include: {
          document: {
            select: {
              id: true,
              detectedLanguage: true,
              translations: { select: { language: true } },
            },
          },
        },
      },
    },
  });

  // Číst smí i členové sdíleného workspace a kdokoli u veřejného svazku;
  // canEdit řekne UI, zda nabízet úpravy (zápisové routy kontrolují vlastníka).
  if (!collection || !(await canReadCollection(userId, collection))) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  return NextResponse.json({ ...collection, canEdit: collection.userId === userId });
}

export async function PATCH(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');
  try {
    const auth = await resolveUserId(request);
    if (auth.error) return auth.error;
    const { userId } = auth;

    const { id } = await params;

    const collection = await prisma.collection.findUnique({ where: { id } });
    if (!collection || collection.userId !== userId) {
      return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: t('invalidJson') }, { status: 400 });
    }

    if (typeof body !== 'object' || body === null) {
      return NextResponse.json({ error: t('invalidBody') }, { status: 400 });
    }

    const {
      name,
      description,
      context,
      contextUrls,
      isPublic,
      slug,
      title,
      author,
      yearFrom,
      yearTo,
      librarySignature,
      abstract: abstractText,
    } = body as {
      name?: unknown;
      description?: unknown;
      context?: unknown;
      contextUrls?: unknown;
      isPublic?: unknown;
      slug?: unknown;
      title?: unknown;
      author?: unknown;
      yearFrom?: unknown;
      yearTo?: unknown;
      librarySignature?: unknown;
      abstract?: unknown;
    };

    const data: {
      name?: string;
      description?: string;
      context?: string;
      contextUrls?: string[];
      isPublic?: boolean;
      slug?: string | null;
      title?: string | null;
      author?: string | null;
      yearFrom?: number | null;
      yearTo?: number | null;
      librarySignature?: string | null;
      abstract?: string | null;
    } = {};

    if (typeof name === 'string' && name.trim() !== '') {
      data.name = name.trim();
    }
    if (typeof description === 'string') {
      data.description = description.trim();
    }
    if (typeof context === 'string') {
      // Jen při změně textu – delší kontext z dřívějška jde dál ukládat beze změny
      // (např. s úpravou seznamu URL).
      if (context !== collection.context && context.length > MAX_CONTEXT_CHARS) {
        return NextResponse.json(
          { error: t('contextTooLong', { max: MAX_CONTEXT_CHARS }) },
          { status: 400 },
        );
      }
      data.context = context;
    }
    if (Array.isArray(contextUrls)) {
      data.contextUrls = contextUrls
        .filter((u): u is string => typeof u === 'string' && u.trim() !== '')
        .map((u) => u.trim());
    }

    // Structured metadata fields
    if (typeof title === 'string') {
      data.title = title.trim() || null;
    } else if (title === null) {
      data.title = null;
    }
    if (typeof author === 'string') {
      data.author = author.trim() || null;
    } else if (author === null) {
      data.author = null;
    }
    // Roky: celé číslo v rozumném rozsahu (sloupec je Int – desetinné číslo nebo
    // hodnota mimo int4 by skončila chybou Prismy), null pole vymaže.
    for (const [key, value] of [
      ['yearFrom', yearFrom],
      ['yearTo', yearTo],
    ] as const) {
      if (value === undefined) continue;
      if (value === null) {
        data[key] = null;
      } else if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= MIN_YEAR &&
        value <= MAX_YEAR
      ) {
        data[key] = value;
      } else {
        return NextResponse.json(
          { error: t('invalidYear', { min: MIN_YEAR, max: MAX_YEAR }) },
          { status: 400 },
        );
      }
    }
    if (typeof librarySignature === 'string') {
      data.librarySignature = librarySignature.trim() || null;
    } else if (librarySignature === null) {
      data.librarySignature = null;
    }
    if (typeof abstractText === 'string') {
      data.abstract = abstractText.trim() || null;
    } else if (abstractText === null) {
      data.abstract = null;
    }

    // Process sharing fields before empty-check
    let sharingFieldsPresent = false;
    let resolvedSlug: string | null = null;

    if (typeof isPublic === 'boolean') {
      data.isPublic = isPublic;
      sharingFieldsPresent = true;

      if (isPublic) {
        if (typeof slug === 'string' && slug.trim() !== '') {
          const slugError = validateSlug(slug.trim());
          if (slugError) {
            return NextResponse.json({ error: slugError }, { status: 400 });
          }
          resolvedSlug = slug.trim();
        } else {
          resolvedSlug = await generateUniqueSlug(collection.name);
        }
        data.slug = resolvedSlug;
      } else {
        data.slug = null;
        resolvedSlug = null;
      }
    } else if (typeof slug === 'string') {
      sharingFieldsPresent = true;
      const slugTrimmed = slug.trim();
      if (slugTrimmed !== '') {
        const slugError = validateSlug(slugTrimmed);
        if (slugError) {
          return NextResponse.json({ error: slugError }, { status: 400 });
        }
        resolvedSlug = slugTrimmed;
        data.slug = resolvedSlug;
      }
    }

    if (Object.keys(data).length === 0) {
      return NextResponse.json({ error: t('nothingToUpdate') }, { status: 400 });
    }

    // When only a slug is sent (rename of an already-public link), data.isPublic
    // is undefined — fall back to the collection's current state so we don't drop
    // the PublicSlug and leave isPublic=true with a dead /view link.
    const effectiveIsPublic =
      typeof data.isPublic === 'boolean' ? data.isPublic : collection.isPublic;

    // Změna textu kontextu ukládá předchozí stav do historie verzí – ve stejné
    // transakci jako zápis (writeCollectionContext), spolu s ostatními poli.
    const { context: newContext, ...otherData } = data;

    if (sharingFieldsPresent || newContext !== undefined) {
      const updated = await withCollectionVersionRetry(() =>
        prisma.$transaction(async (tx) => {
          if (sharingFieldsPresent) {
            await tx.publicSlug.deleteMany({ where: { targetId: id } });

            if (effectiveIsPublic && resolvedSlug) {
              await tx.publicSlug.create({
                data: {
                  slug: resolvedSlug,
                  targetType: 'collection',
                  targetId: id,
                },
              });

              // Add to public workspace (ensure it exists first)
              await tx.workspace.upsert({
                where: { id: PUBLIC_WORKSPACE_ID },
                create: { id: PUBLIC_WORKSPACE_ID, name: 'Veřejné dokumenty', type: 'public' },
                update: {},
              });
              // Use upsert-like pattern: delete then create to avoid unique constraint errors
              await tx.workspaceItem.deleteMany({
                where: { workspaceId: PUBLIC_WORKSPACE_ID, collectionId: id },
              });
              await tx.workspaceItem.create({
                data: { workspaceId: PUBLIC_WORKSPACE_ID, collectionId: id },
              });
            } else {
              // Remove from public workspace when unpublishing
              await tx.workspaceItem.deleteMany({
                where: { workspaceId: PUBLIC_WORKSPACE_ID, collectionId: id },
              });
            }
          }

          if (newContext === undefined) {
            return tx.collection.update({ where: { id }, data });
          }

          const { updated: written } = await writeCollectionContext(tx, {
            collectionId: id,
            context: newContext,
            source: 'manual_edit',
            data: otherData,
          });
          // Svazek mezitím zmizel (smazání v jiném požadavku) – stejná odpověď
          // jako dřív přes chybu `update` (P2025 → 500 by byla horší).
          return written ? tx.collection.findUnique({ where: { id } }) : null;
        }),
      );
      if (sharingFieldsPresent) invalidatePublicCollections();
      if (!updated) {
        return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
      }
      return NextResponse.json(updated);
    }

    const updated = await prisma.collection.update({
      where: { id },
      data,
    });
    return NextResponse.json(updated);
  } catch (err) {
    console.error('[collections/PATCH] Error:', err);
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code: string }).code === 'P2002' &&
      // Kolize čísla verze kontextu (po vyčerpání opakování) není obsazený slug.
      !isCollectionVersionCollision(err)
    ) {
      return NextResponse.json({ error: t('slugTaken') }, { status: 409 });
    }
    // Detail (chyba Prismy) jen do logu výše.
    return NextResponse.json({ error: t('serverError') }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: RouteContext,
): Promise<NextResponse> {
  const t = await getApiTranslations(request, 'api');

  const auth = await resolveUserId(request);
  if (auth.error) return auth.error;
  const { userId } = auth;

  const { id } = await params;

  const collection = await prisma.collection.findUnique({ where: { id } });
  if (!collection || collection.userId !== userId) {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }

  try {
    await prisma.$transaction(async (tx) => {
      await tx.publicSlug.deleteMany({ where: { targetId: id } });
      // Orphan pages: set collectionId to null (done by onDelete: SetNull in schema)
      await tx.collection.delete({ where: { id } });
    });
    invalidatePublicCollections();
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: t('collectionNotFound') }, { status: 404 });
  }
}
