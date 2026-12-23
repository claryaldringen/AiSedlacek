/**
 * Úložiště na lokálním disku – jediná implementace pro web i worker.
 *
 * Záměrně NENÍ v `index.ts`: používá `fs`, `path` a `crypto`, takže se importuje
 * jen přes `@ai-sedlacek/shared/local-storage` ze serverového kódu. Hlavní vstup
 * balíčku berou i klientské komponenty a Node moduly by rozbily klientský bundle.
 */
import { STORED_IMAGE_EXTENSIONS } from './domain/storage';
import type { IStorageProvider, StorageResult, StoredImageExtension } from './domain/storage';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';

/**
 * Přípona rozepsaného souboru. Caddy na `/uploads/*` servíruje jen obrázkové
 * přípony (docs/caddy-uploads.md), takže rozepsaný soubor vrací 404.
 */
export const PARTIAL_UPLOAD_SUFFIX = '.partial';

/**
 * Zapíše soubor atomicky: data do dočasného souboru ve stejném adresáři,
 * `fsync` a teprve pak `rename` na finální jméno. Pod finálním jménem tak nikdy
 * neleží useknutý soubor – noční rsync s `--ignore-existing` by ho jinak
 * zkopíroval a už nikdy nenahradil. Po chybě se dočasný soubor smaže.
 */
async function writeAtomically(filePath: string, data: Buffer): Promise<void> {
  const tmpPath = `${filePath}${PARTIAL_UPLOAD_SUFFIX}`;
  try {
    const handle = await fs.open(tmpPath, 'wx');
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export class LocalStorageProvider implements IStorageProvider {
  private readonly uploadDir: string;

  constructor(uploadDir?: string) {
    this.uploadDir = uploadDir ?? process.env['UPLOAD_DIR'] ?? 'tmp/uploads';
  }

  /**
   * Resolve a caller-supplied relative path inside the upload dir, rejecting any
   * attempt to escape it (`..`, absolute paths, symlink-style tricks). Without
   * this, the unauthenticated /api/images/[...path] route would allow reading
   * arbitrary files (e.g. .env, /etc/passwd) via path traversal.
   */
  private resolveWithin(filePath: string): string {
    const base = path.resolve(this.uploadDir);
    const full = path.resolve(base, filePath);
    if (full !== base && !full.startsWith(base + path.sep)) {
      throw new Error('Path escapes upload directory');
    }
    return full;
  }

  /**
   * Store under `<uuid>.<extension>`. The client's filename never reaches the
   * disk: Caddy serves /uploads/* straight from this directory and picks the
   * Content-Type by extension, so only image extensions may be written. The
   * runtime check backs up the type for callers that bypass it (casts, JS).
   */
  async upload(file: Buffer, extension: StoredImageExtension): Promise<StorageResult> {
    if (!(STORED_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) {
      throw new Error(`Refusing to store file with extension "${String(extension)}"`);
    }
    await fs.mkdir(this.uploadDir, { recursive: true });
    const uniqueName = `${crypto.randomUUID()}.${extension}`;
    const filePath = path.join(this.uploadDir, uniqueName);
    await writeAtomically(filePath, file);
    return { url: `/uploads/${uniqueName}`, path: uniqueName };
  }

  async read(filePath: string): Promise<Buffer> {
    return fs.readFile(this.resolveWithin(filePath));
  }

  getUrl(filePath: string): string {
    return `/uploads/${filePath}`;
  }

  async delete(filePath: string): Promise<void> {
    await fs.unlink(this.resolveWithin(filePath));
  }
}
