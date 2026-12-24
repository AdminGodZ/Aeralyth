import {
  displayPreview,
  type PreviewKind,
} from "@/features/vault/file-preview";

/**
 * Browsers can only hand images and text to other apps through the
 * clipboard; other files have no clipboard form a web page may write.
 */
export type CopyKind = "image" | "text";

/** Copying holds the file in memory twice (the file and its PNG). */
export const MAX_COPY_BYTES: Record<CopyKind, number> = {
  image: 32 * 1024 * 1024,
  text: 4 * 1024 * 1024,
};

export function copyKindOf(
  kind: PreviewKind | null,
  sizeBytes: number,
): CopyKind | null {
  if (kind !== "image" && kind !== "text") return null;
  return sizeBytes <= MAX_COPY_BYTES[kind] ? kind : null;
}

export function clipboardWriteSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    typeof ClipboardItem !== "undefined"
  );
}

/**
 * Puts a file on the clipboard. Call it straight from the click or key press:
 * the clipboard item is created at once and filled when `blob` resolves, which
 * keeps the user's gesture valid in Safari while the file is still decrypting.
 * Images are written as PNG, the one image type every browser accepts.
 */
export async function copyFileToClipboard(
  kind: CopyKind,
  blob: Promise<Blob>,
): Promise<void> {
  if (!clipboardWriteSupported()) {
    throw new Error("This browser cannot copy files to the clipboard.");
  }
  const item =
    kind === "image"
      ? new ClipboardItem({ "image/png": blob.then(toPng) })
      : new ClipboardItem({
          "text/plain": blob.then(
            (value) => new Blob([value], { type: "text/plain" }),
          ),
        });
  await navigator.clipboard.write([item]);
}

async function toPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  // An <img> decodes every format the browser shows, SVG included.
  const { url, release } = await displayPreview("image", blob, blob.type);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth || 1;
    canvas.height = image.naturalHeight || 1;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This image could not be copied.");
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (png) =>
          png
            ? resolve(png)
            : reject(new Error("This image could not be copied.")),
        "image/png",
      );
    });
  } catch (failure) {
    if (failure instanceof Error && failure.message.startsWith("This image"))
      throw failure;
    throw new Error("This browser cannot copy this image format.");
  } finally {
    release();
  }
}
