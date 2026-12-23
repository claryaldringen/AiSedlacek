import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import cs from '@/messages/cs.json';
import { pngClaimingSize } from '@/lib/infrastructure/__tests__/image-fixtures';

// SEC-1: every path that stores a user-supplied image (multipart upload, URL
// import, CLI upload-url) must decide the format from the CONTENT and store it
// as `<uuid>.<extension of the detected format>`.

// ── Mocks ────────────────────────────────────────────────

const mockPageFindFirst = vi.fn();
const mockPageCreate = vi.fn();
const mockPageAggregate = vi.fn();
const mockPageUpdate = vi.fn();

const mockExecuteRaw = vi.fn();

vi.mock('@/lib/infrastructure/db', () => {
  const page = {
    findFirst: (...args: unknown[]) => mockPageFindFirst(...args),
    create: (...args: unknown[]) => mockPageCreate(...args),
    aggregate: (...args: unknown[]) => mockPageAggregate(...args),
    update: (...args: unknown[]) => mockPageUpdate(...args),
  };
  const tx = { page, $executeRaw: (...args: unknown[]) => mockExecuteRaw(...args) };
  return {
    prisma: { page, $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) },
  };
});

vi.mock('@/lib/infrastructure/auth-utils', () => ({
  resolveUserId: vi.fn().mockResolvedValue({ userId: 'user-1' }),
  getAuthenticatedUserId: vi.fn().mockResolvedValue({ userId: 'user-1' }),
}));

const mockGetOwnedCollection = vi.fn();
vi.mock('@/lib/infrastructure/authz', () => ({
  getOwnedCollection: (...args: unknown[]) => mockGetOwnedCollection(...args),
}));

const mockUpload = vi.fn();
const mockStorageDelete = vi.fn();
vi.mock('@/lib/adapters/storage', () => ({
  getStorage: () => ({
    upload: (...args: unknown[]) => mockUpload(...args),
    delete: (...args: unknown[]) => mockStorageDelete(...args),
  }),
  storageKeyFromImageUrl: (url: string) => url.replace(/^\/uploads\//, ''),
}));

const mockSafeFetch = vi.fn();
vi.mock('@/lib/infrastructure/safe-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/infrastructure/safe-fetch')>()),
  safeFetch: (...args: unknown[]) => mockSafeFetch(...args),
}));

vi.mock('@/lib/infrastructure/prefetch-cache', () => ({
  getOrWait: vi.fn().mockResolvedValue(null),
}));

import { POST as upload } from '@/app/api/pages/upload/route';
import { POST as importUrl } from '@/app/api/pages/import-url/route';
import { POST as uploadUrl } from '@/app/api/pages/upload-url/route';
import { UnsafeUrlError } from '@/lib/infrastructure/safe-fetch';

// ── Fixtures ─────────────────────────────────────────────

const HTML = Buffer.from('<!doctype html><html><body><script>alert(document.cookie)</script>');
const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>',
);
const CORRUPT_JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), HTML]);

function image(format: 'png' | 'jpeg' | 'gif'): Promise<Buffer> {
  return sharp({ create: { width: 40, height: 30, channels: 3, background: '#c8b48c' } })
    .toFormat(format)
    .toBuffer();
}

function file(content: Buffer, name: string, options?: FilePropertyBag): File {
  return new File([new Uint8Array(content)], name, options);
}

function uploadRequest(upload: File, collectionId?: string): NextRequest {
  const form = new FormData();
  form.append('files', upload);
  if (collectionId) form.append('collectionId', collectionId);
  return new NextRequest('http://localhost/api/pages/upload', {
    method: 'POST',
    body: form,
    headers: { 'x-locale': 'cs' },
  });
}

function jsonRequest(path: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-locale': 'cs' },
  });
}

function remote(body: Buffer, headers: Record<string, string>): Response {
  return new Response(new Uint8Array(body), { status: 200, headers });
}

/** Extensions passed to storage.upload, in call order. */
function storedExtensions(): unknown[] {
  return mockUpload.mock.calls.map((call) => call[1]);
}

beforeEach(() => {
  vi.clearAllMocks();
  let n = 0;
  mockUpload.mockImplementation(async (_buf: Buffer, ext: string) => {
    n++;
    return { url: `/uploads/stored-${n}.${ext}`, path: `stored-${n}.${ext}` };
  });
  mockStorageDelete.mockResolvedValue(undefined);
  mockPageFindFirst.mockResolvedValue(null);
  mockPageCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'page-new',
    ...data,
  }));
  mockPageAggregate.mockResolvedValue({ _max: { order: null } });
  mockGetOwnedCollection.mockResolvedValue({ id: 'col-1' });
});

// ── POST /api/pages/upload ───────────────────────────────

describe('POST /api/pages/upload – content validation', () => {
  it('rejects HTML declared as image/jpeg and stores nothing', async () => {
    const res = await upload(uploadRequest(file(HTML, 'x.html', { type: 'image/jpeg' })));
    const json = await res.json();

    expect(json.pages).toEqual([]);
    expect(json.errors).toEqual([{ filename: 'x.html', error: cs.api.unsupportedFormat }]);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockPageCreate).not.toHaveBeenCalled();
  });

  it('rejects SVG declared as image/png', async () => {
    const res = await upload(uploadRequest(file(SVG, 'scan.png', { type: 'image/png' })));
    const json = await res.json();

    expect(json.errors[0].error).toBe(cs.api.unsupportedFormat);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('rejects an image that cannot be decoded', async () => {
    const res = await upload(uploadRequest(file(CORRUPT_JPEG, 'scan.jpg', { type: 'image/jpeg' })));
    const json = await res.json();

    expect(json.errors[0].error).toBe(cs.api.invalidImage);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockPageCreate).not.toHaveBeenCalled();
  });

  it('rejects an image above the pixel limit (SEC-13)', async () => {
    const bomb = await pngClaimingSize(12_000, 12_000);
    const res = await upload(uploadRequest(file(bomb, 'bomb.png', { type: 'image/png' })));
    const json = await res.json();

    expect(json.errors[0].error).toBe(cs.api.imageTooManyPixels.replace('{max}', '100'));
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('stores a PNG as .png even when the client name and type lie', async () => {
    const png = await image('png');
    const res = await upload(uploadRequest(file(png, 'scan.html', { type: 'text/html' })));
    const json = await res.json();

    expect(json.errors).toEqual([]);
    expect(storedExtensions()).toEqual(['png', 'jpg']); // original + JPEG thumbnail
    expect(mockUpload.mock.calls[0]![0]).toEqual(png);
    const data = mockPageCreate.mock.calls[0]![0].data;
    expect(data).toMatchObject({
      filename: 'scan.html', // display only
      imageUrl: '/uploads/stored-1.png',
      thumbnailUrl: '/uploads/stored-2.jpg',
      mimeType: 'image/png',
      width: 40,
      height: 30,
    });
  });

  it('accepts a file without MIME type (CLI sends a bare Blob)', async () => {
    const jpeg = await image('jpeg');
    const res = await upload(uploadRequest(file(jpeg, 'scan.jpg')));
    const json = await res.json();

    expect(json.errors).toEqual([]);
    expect(storedExtensions()[0]).toBe('jpg');
    expect(mockPageCreate.mock.calls[0]![0].data.mimeType).toBe('image/jpeg');
  });

  it('never shares a stored file with another page of the same hash', async () => {
    // Dřív se soubor cizího uživatele se stejným hashem použil znovu – vlastník
    // ho mohl smazat pod právě vznikající stránkou. Každý upload má vlastní soubor
    // a podle hashe se hledá jen duplicita u téhož uživatele.
    mockPageFindFirst.mockImplementation(async ({ where }: { where: { userId?: string } }) =>
      where.userId ? null : { imageUrl: '/uploads/legacy-scan.png' },
    );
    const png = await image('png');
    await upload(uploadRequest(file(png, 'scan.png', { type: 'image/png' })));

    expect(storedExtensions()).toEqual(['png', 'jpg']);
    expect(mockPageCreate.mock.calls[0]![0].data.imageUrl).toBe('/uploads/stored-1.png');
    for (const [args] of mockPageFindFirst.mock.calls) {
      expect((args as { where: { userId?: string } }).where.userId).toBe('user-1');
    }
  });
});

describe('POST /api/pages/upload – dedup, order and cleanup', () => {
  it('ignores archived pages when looking for a duplicate', async () => {
    const png = await image('png');
    const res = await upload(uploadRequest(file(png, 'scan.png', { type: 'image/png' })));

    expect((await res.json()).errors).toEqual([]);
    expect(mockPageFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'user-1', status: { not: 'archived' } }),
      }),
    );
  });

  it('reports a duplicate of a visible page and stores nothing', async () => {
    mockPageFindFirst.mockResolvedValue({ id: 'page-old', collectionId: 'col-1' });
    const png = await image('png');
    const res = await upload(uploadRequest(file(png, 'scan.png', { type: 'image/png' })));
    const json = await res.json();

    expect(json.errors).toEqual([{ filename: 'scan.png', error: cs.api.duplicateImage }]);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockPageCreate).not.toHaveBeenCalled();
  });

  it('appends the page to the end of the collection inside a locked transaction', async () => {
    mockPageAggregate.mockResolvedValue({ _max: { order: 6 } });
    const png = await image('png');
    await upload(uploadRequest(file(png, 'scan.png', { type: 'image/png' }), 'col-1'));

    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
    expect(mockPageAggregate).toHaveBeenCalledWith({
      where: { collectionId: 'col-1' },
      _max: { order: true },
    });
    expect(mockPageCreate.mock.calls[0]![0].data).toMatchObject({
      collectionId: 'col-1',
      order: 7,
    });
  });

  it('deletes the files it wrote when the page cannot be created, without leaking the error', async () => {
    mockPageCreate.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const png = await image('png');

    const res = await upload(uploadRequest(file(png, 'scan.png', { type: 'image/png' })));
    const json = await res.json();
    errorSpy.mockRestore();

    expect(json.pages).toEqual([]);
    expect(json.errors).toEqual([{ filename: 'scan.png', error: cs.api.serverError }]);
    expect(mockStorageDelete.mock.calls.map((c) => c[0])).toEqual(['stored-1.png', 'stored-2.jpg']);
  });
});

describe('POST /api/pages/upload – request size limits', () => {
  it('rejects a request whose declared body exceeds the limit before parsing it', async () => {
    const form = new FormData();
    form.append('files', file(HTML, 'x.jpg', { type: 'image/jpeg' }));
    const req = new NextRequest('http://localhost/api/pages/upload', {
      method: 'POST',
      body: form,
      headers: { 'x-locale': 'cs', 'content-length': String(500 * 1024 * 1024) },
    });

    const res = await upload(req);

    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe(cs.api.requestTooLarge);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('caps the request at one 20 MB file + 1 MB form overhead (22 020 096 B)', async () => {
    const form = new FormData();
    form.append('files', file(HTML, 'x.jpg', { type: 'image/jpeg' }));
    const req = new NextRequest('http://localhost/api/pages/upload', {
      method: 'POST',
      body: form,
      headers: { 'x-locale': 'cs', 'content-length': String(21 * 1024 * 1024 + 1) },
    });

    const res = await upload(req);

    expect(res.status).toBe(413);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('rejects more than one file in one request (UI and CLI upload one at a time)', async () => {
    const form = new FormData();
    for (let i = 0; i < 2; i++)
      form.append('files', file(HTML, `${i}.jpg`, { type: 'image/jpeg' }));
    const req = new NextRequest('http://localhost/api/pages/upload', {
      method: 'POST',
      body: form,
      headers: { 'x-locale': 'cs' },
    });

    const res = await upload(req);

    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe(cs.api.tooManyFiles);
    expect(mockUpload).not.toHaveBeenCalled();
  });
});

// ── POST /api/pages/import-url ───────────────────────────

describe('POST /api/pages/import-url – content validation', () => {
  it('rejects HTML served as image/jpeg and stores nothing', async () => {
    mockSafeFetch.mockResolvedValue(
      remote(HTML, {
        'content-type': 'image/jpeg',
        'content-disposition': 'attachment; filename="evil.html"',
      }),
    );
    const res = await importUrl(jsonRequest('/api/pages/import-url', { url: 'https://e.org/x' }));

    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(cs.api.unsupportedFormat);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockPageCreate).not.toHaveBeenCalled();
  });

  it('stores by detected format, ignoring Content-Type and Content-Disposition', async () => {
    const png = await image('png');
    mockSafeFetch.mockResolvedValue(
      remote(png, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="evil.svg"',
      }),
    );
    const res = await importUrl(jsonRequest('/api/pages/import-url', { url: 'https://e.org/x' }));

    expect(res.status).toBe(201);
    expect(storedExtensions()).toEqual(['png', 'jpg']);
    expect(mockPageCreate.mock.calls[0]![0].data).toMatchObject({
      filename: 'evil.svg', // display only
      imageUrl: '/uploads/stored-1.png',
      mimeType: 'image/png',
      width: 40,
      height: 30,
    });
  });

  it('still accepts GIF', async () => {
    mockSafeFetch.mockResolvedValue(remote(await image('gif'), { 'content-type': 'image/gif' }));
    const res = await importUrl(
      jsonRequest('/api/pages/import-url', { url: 'https://e.org/a.gif' }),
    );

    expect(res.status).toBe(201);
    expect(storedExtensions()[0]).toBe('gif');
  });

  it('checks the collection before writing anything to storage', async () => {
    mockGetOwnedCollection.mockResolvedValue(null);
    mockSafeFetch.mockResolvedValue(remote(await image('png'), { 'content-type': 'image/png' }));
    const res = await importUrl(
      jsonRequest('/api/pages/import-url', { url: 'https://e.org/a.png', collectionId: 'other' }),
    );

    expect(res.status).toBe(404);
    expect(mockUpload).not.toHaveBeenCalled();
  });
});

// ── POST /api/pages/upload-url (CLI) ─────────────────────

describe('POST /api/pages/upload-url – content validation', () => {
  it('rejects HTML served as image/png and stores nothing', async () => {
    mockSafeFetch.mockResolvedValue(remote(HTML, { 'content-type': 'image/png' }));
    const res = await uploadUrl(
      jsonRequest('/api/pages/upload-url', { urls: ['https://e.org/x.png'] }),
    );
    const json = await res.json();

    expect(json.pages).toEqual([]);
    expect(json.errors).toEqual([{ url: 'https://e.org/x.png', error: cs.api.unsupportedFormat }]);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('stores by detected format regardless of Content-Type', async () => {
    mockSafeFetch.mockResolvedValue(
      remote(await image('png'), { 'content-type': 'application/octet-stream' }),
    );
    const res = await uploadUrl(
      jsonRequest('/api/pages/upload-url', { urls: ['https://e.org/page.html'] }),
    );
    const json = await res.json();

    expect(json.errors).toEqual([]);
    expect(storedExtensions()).toEqual(['png', 'jpg']);
    expect(mockPageCreate.mock.calls[0]![0].data).toMatchObject({
      filename: 'page.html',
      imageUrl: '/uploads/stored-1.png',
      mimeType: 'image/png',
    });
  });
});

// ── Chybové hlášky a dedup importů z URL ─────────────────

describe('URL imports – errors do not leak internals', () => {
  it('import-url: blocked address is reported without the resolved IP', async () => {
    mockSafeFetch.mockRejectedValue(new UnsafeUrlError('blocked address: 10.0.0.5'));

    const res = await importUrl(
      jsonRequest('/api/pages/import-url', { url: 'https://intranet.example/a.png' }),
    );

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: cs.api.urlNotAllowed });
  });

  it('import-url: network failure is reported with a generic message', async () => {
    mockSafeFetch.mockRejectedValue(new Error('getaddrinfo ENOTFOUND db.internal'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await importUrl(jsonRequest('/api/pages/import-url', { url: 'https://e.org/a' }));
    errorSpy.mockRestore();

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: cs.api.downloadFailed });
  });

  it('import-url: unexpected failure returns a generic 500 and cleans up files', async () => {
    mockSafeFetch.mockResolvedValue(remote(await image('png'), { 'content-type': 'image/png' }));
    mockPageCreate.mockRejectedValue(new Error('Invalid `prisma.page.create()` invocation'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await importUrl(jsonRequest('/api/pages/import-url', { url: 'https://e.org/a' }));
    errorSpy.mockRestore();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: cs.api.serverError });
    expect(mockStorageDelete).toHaveBeenCalledTimes(2);
  });

  it('import-url: an archived page does not count as a duplicate', async () => {
    mockSafeFetch.mockResolvedValue(remote(await image('png'), { 'content-type': 'image/png' }));

    const res = await importUrl(jsonRequest('/api/pages/import-url', { url: 'https://e.org/a' }));

    expect(res.status).toBe(201);
    expect(mockPageFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { not: 'archived' } }),
      }),
    );
  });

  it('upload-url: blocked address and network failure are reported without details', async () => {
    mockSafeFetch
      .mockRejectedValueOnce(new UnsafeUrlError('blocked address: 169.254.169.254'))
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.5:80'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await uploadUrl(
      jsonRequest('/api/pages/upload-url', {
        urls: ['https://a.example/1', 'https://b.example/2'],
      }),
    );
    errorSpy.mockRestore();

    expect((await res.json()).errors).toEqual([
      { url: 'https://a.example/1', error: cs.api.urlNotAllowed },
      { url: 'https://b.example/2', error: cs.api.downloadFailed },
    ]);
  });
});

describe('POST /api/pages/upload-url – order and blank detection like the UI upload', () => {
  it('gives each imported page the next order in the collection', async () => {
    const png = await image('png');
    const jpeg = await image('jpeg');
    mockSafeFetch
      .mockResolvedValueOnce(remote(png, { 'content-type': 'image/png' }))
      .mockResolvedValueOnce(remote(jpeg, { 'content-type': 'image/jpeg' }));
    mockPageAggregate
      .mockResolvedValueOnce({ _max: { order: null } })
      .mockResolvedValueOnce({ _max: { order: 0 } });

    const res = await uploadUrl(
      jsonRequest('/api/pages/upload-url', {
        urls: ['https://e.org/1.png', 'https://e.org/2.jpg'],
        collectionId: 'col-1',
      }),
    );

    expect((await res.json()).errors).toEqual([]);
    expect(mockPageCreate.mock.calls.map((c) => c[0].data.order)).toEqual([0, 1]);
  });

  it('marks a page without writing as blank', async () => {
    // Jednobarevná plocha = žádné hrany → prázdná stránka.
    mockSafeFetch.mockResolvedValue(remote(await image('png'), { 'content-type': 'image/png' }));

    await uploadUrl(jsonRequest('/api/pages/upload-url', { urls: ['https://e.org/1.png'] }));

    expect(mockPageCreate.mock.calls[0]![0].data.status).toBe('blank');
  });

  it('rejects an oversized JSON body with 413', async () => {
    const res = await uploadUrl(
      jsonRequest('/api/pages/upload-url', { urls: ['https://e.org/' + 'a'.repeat(1024 * 1024)] }),
    );

    expect(res.status).toBe(413);
    expect(mockSafeFetch).not.toHaveBeenCalled();
  });
});
