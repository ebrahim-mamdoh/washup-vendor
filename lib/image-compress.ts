/**
 * Shrinks an image in the browser before it is uploaded to Supabase Storage, so phone photos
 * (4–12 MB, 4000+ px) are stored at a size the screens actually use.
 *
 * - Only JPEG / PNG / WebP are touched; anything else (PDF KYC documents) is returned as-is.
 * - The longest side is capped at `maxDimension`, then the image is re-encoded at `quality`.
 * - Re-encoding drops EXIF / XMP (GPS, camera, owner name); the EXIF rotation is applied first,
 *   so the stored pixels are already upright.
 * - Browsers that cannot encode WebP (older Safari returns PNG from `toBlob`) fall back to JPEG.
 * - Any failure returns the original file: the upload route still validates and limits it.
 *
 * Cost: one decode + one encode on the user's device (≈100–400 ms for a 12 MP photo), no server CPU.
 */

export type ImageTarget = {
  /** Longest side in px after resizing (never upscaled). */
  maxDimension: number;
  /** Encoder quality 0–1. */
  quality: number;
  /** Preferred output format. */
  type: "image/webp" | "image/jpeg";
};

/** Storefront / branch photos: shown as cards and a full-screen gallery in the apps. */
export const BRANCH_PHOTO: ImageTarget = { maxDimension: 1920, quality: 0.8, type: "image/webp" };

/**
 * Photos of KYC documents (commercial register, tax card): larger and JPEG so small print stays
 * legible and the private bucket accepts it even before webp is allowed there.
 */
export const DOCUMENT_PHOTO: ImageTarget = { maxDimension: 2400, quality: 0.85, type: "image/jpeg" };

const COMPRESSIBLE = new Set(["image/jpeg", "image/png", "image/webp"]);
const EXT: Record<string, string> = { "image/webp": ".webp", "image/jpeg": ".jpg", "image/png": ".png" };

/** Output size for a source of `width`×`height` whose longest side must fit `maxDimension`. */
export function fitWithin(width: number, height: number, maxDimension: number) {
  const scale = Math.min(1, maxDimension / Math.max(width, height, 1));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: scale < 1,
  };
}

function encode(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

function renamed(name: string, type: string): string {
  const base = name.replace(/\.[^./\\]+$/, "") || "image";
  return base + (EXT[type] ?? "");
}

export async function compressImage(file: File, target: ImageTarget): Promise<File> {
  if (!COMPRESSIBLE.has(file.type) || typeof createImageBitmap !== "function" || typeof document === "undefined") {
    return file;
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return file; // not decodable here (corrupt / unsupported) — let the server decide
  }

  try {
    const { width, height, resized } = fitWithin(bitmap.width, bitmap.height, target.maxDimension);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;

    const draw = (opaque: boolean) => {
      ctx.clearRect(0, 0, width, height);
      if (opaque) {
        // JPEG has no alpha: paint transparent PNG areas white instead of black.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(bitmap, 0, 0, width, height);
    };

    draw(target.type === "image/jpeg");
    let blob = await encode(canvas, target.type, target.quality);
    if (blob && blob.type !== target.type) {
      // The browser ignored the requested format (no WebP encoder): use JPEG instead of a big PNG.
      draw(true);
      blob = await encode(canvas, "image/jpeg", target.quality);
    }
    if (!blob || blob.size === 0 || !COMPRESSIBLE.has(blob.type)) return file;

    // A small, already well-compressed image that needed no resizing: keep the original bytes.
    if (!resized && blob.size >= file.size) return file;

    return new File([blob], renamed(file.name, blob.type), { type: blob.type, lastModified: Date.now() });
  } catch {
    return file;
  } finally {
    bitmap.close();
  }
}
