import type { Metadata } from 'sharp';
import { STORED_IMAGE_EXTENSIONS, type StoredImageExtension } from '@ai-sedlacek/shared';
import { detectImageFormat, type ImageFormat } from '@ai-sedlacek/shared/image-format';
import { MAX_INPUT_PIXELS, sharpForUntrustedInput } from '@ai-sedlacek/ocr/image-limits';
import { renderThumbnail } from './thumbnails';

/**
 * Validation of user-supplied images (multipart upload, URL import, CLI
 * upload-url). Caddy serves /uploads/* straight from disk and derives the
 * Content-Type from the file extension, so the format is decided from the
 * file CONTENT only – never from `File.type`, the Content-Type header, the
 * client filename or Content-Disposition – and the stored name gets the
 * extension of the detected format (see IStorageProvider.upload).
 */

// Magic-byte detection is shared with the CLI (packages/shared/src/image-format.ts).
// It runs before sharp so that libvips never parses anything else (SVG, PDF,
// HEIF, ...) – smaller attack surface than letting the decoder sniff content.
export { detectImageFormat };
export type { ImageFormat };

const FORMAT_INFO: Record<ImageFormat, { extension: StoredImageExtension; mimeType: string }> = {
  jpeg: { extension: 'jpg', mimeType: 'image/jpeg' },
  png: { extension: 'png', mimeType: 'image/png' },
  webp: { extension: 'webp', mimeType: 'image/webp' },
  tiff: { extension: 'tif', mimeType: 'image/tiff' },
  gif: { extension: 'gif', mimeType: 'image/gif' },
};

// Pixel limit and sharp options for untrusted input live in one place, shared
// with the OCR image preparation (packages/ocr/src/image-limits.ts).
export { MAX_INPUT_PIXELS, sharpForUntrustedInput };

export type InvalidImageReason = 'unsupported_format' | 'undecodable' | 'too_many_pixels';

export class InvalidImageError extends Error {
  readonly reason: InvalidImageReason;

  constructor(reason: InvalidImageReason, detail?: string) {
    super(detail ? `Invalid image (${reason}): ${detail}` : `Invalid image (${reason})`);
    this.name = 'InvalidImageError';
    this.reason = reason;
  }
}

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** Localized message (namespace `api`) for an invalid-image rejection. */
export function invalidImageMessage(err: InvalidImageError, t: Translate): string {
  switch (err.reason) {
    case 'unsupported_format':
      return t('unsupportedFormat');
    case 'too_many_pixels':
      return t('imageTooManyPixels', { max: MAX_INPUT_PIXELS / 1_000_000 });
    default:
      return t('invalidImage');
  }
}

export interface ValidatedImage {
  format: ImageFormat;
  /** Extension to store the file under – derived from the detected format. */
  extension: StoredImageExtension;
  mimeType: string;
  width: number;
  height: number;
  /** JPEG thumbnail; rendering it is what proves the whole image decodes. */
  thumbnail: Buffer;
}

function toInvalidImageError(err: unknown): InvalidImageError {
  if (err instanceof InvalidImageError) return err;
  const message = err instanceof Error ? err.message : String(err);
  // sharp: "Input image exceeds pixel limit"
  const reason = /pixel limit/i.test(message) ? 'too_many_pixels' : 'undecodable';
  return new InvalidImageError(reason, message);
}

/**
 * Verify that `buffer` is a decodable JPEG, PNG, WebP or TIFF (GIF only when
 * `allowGif`) and return its format, dimensions and a thumbnail. Throws
 * InvalidImageError otherwise. Call it BEFORE writing anything to storage.
 */
export async function validateImage(
  buffer: Buffer,
  options: { allowGif?: boolean } = {},
): Promise<ValidatedImage> {
  const format = detectImageFormat(buffer);
  if (!format || (format === 'gif' && !options.allowGif)) {
    throw new InvalidImageError('unsupported_format');
  }

  let metadata: Metadata;
  try {
    metadata = await sharpForUntrustedInput(buffer).metadata();
  } catch (err) {
    throw toInvalidImageError(err);
  }
  // libvips sniffs the content on its own – both detectors must agree.
  if (metadata.format !== format) {
    throw new InvalidImageError('unsupported_format', `detected ${String(metadata.format)}`);
  }
  const { width, height } = metadata;
  if (!width || !height) throw new InvalidImageError('undecodable', 'missing dimensions');

  // metadata() reads only the header. Rendering the thumbnail decodes all pixel
  // data, so a valid header followed by garbage or a truncated file fails here.
  let thumbnail: Buffer;
  try {
    thumbnail = await renderThumbnail(sharpForUntrustedInput(buffer));
  } catch (err) {
    throw toInvalidImageError(err);
  }

  const { extension, mimeType } = FORMAT_INFO[format];
  return { format, extension, mimeType, width, height, thumbnail };
}

/**
 * True if an already stored file (cross-user dedup by hash) may be reused for
 * a new page: only files whose name ends in an image extension. Files stored
 * before content validation kept the client's extension (.html, .svg) and must
 * not be handed out again.
 */
export function isReusableStoredImageUrl(imageUrl: string): boolean {
  const ext = imageUrl.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (!ext) return false;
  return (
    (STORED_IMAGE_EXTENSIONS as readonly string[]).includes(ext) || ext === 'jpeg' || ext === 'tiff'
  );
}
