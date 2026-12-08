export type NewItemKind = "folder" | "text";

export const DEFAULT_NEW_ITEM_NAME: Record<NewItemKind, string> = {
  folder: "New folder",
  text: "Untitled.txt",
};

/** Longest text a new file may be written with in the browser (1 MiB). */
export const MAX_NEW_TEXT_FILE_BYTES = 1024 * 1024;

const TEXT_TYPES: Record<string, string> = {
  csv: "text/csv;charset=utf-8",
  htm: "text/html;charset=utf-8",
  html: "text/html;charset=utf-8",
  json: "application/json",
  md: "text/markdown;charset=utf-8",
  markdown: "text/markdown;charset=utf-8",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
};

/**
 * The type a new text file is stored with. Anything typed in the editor is
 * text, so an unknown extension (or none) is plain text rather than binary.
 */
export function textFileType(name: string): string {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return TEXT_TYPES[extension] ?? "text/plain;charset=utf-8";
}

/** A file holding `content` as UTF-8, ready for the normal upload path. */
export function newTextFile(name: string, content: string): File {
  return new File([content], name, {
    type: textFileType(name),
    lastModified: Date.now(),
  });
}

export function newTextFileSizeError(content: string): string | null {
  return new TextEncoder().encode(content).length > MAX_NEW_TEXT_FILE_BYTES
    ? "Text files written here can be at most 1 MiB. Upload larger files instead."
    : null;
}
