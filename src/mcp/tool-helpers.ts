import type { ItemFailure, Target } from "@/mcp/operations";
import { labelOf, printable, printableMessage } from "@/mcp/printable";
import type { VaultEntry } from "@/mcp/session";
import {
  type JsonSchema,
  MultilineError,
  type ToolDefinition,
  type ToolResult,
} from "@/mcp/stdio-server";

export const MAX_BATCH_ITEMS = 1_000;

/** For tools that only look something up. */
export const readOnlyAnnotations: ToolDefinition["annotations"] = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const pathProperty: JsonSchema = {
  type: "string",
  description:
    "Absolute vault path such as /Documents/report.pdf, as the tools print it. Use / for the top level.",
  maxLength: 4096,
};

export const idProperty: JsonSchema = {
  type: "string",
  description:
    "Item id from an earlier listing (fil_…). Use it instead of path when names repeat.",
  maxLength: 128,
};

export const pathsProperty: JsonSchema = {
  type: "array",
  description: "Several vault paths, to act on many items in one call.",
  items: { type: "string", maxLength: 4096 },
  maxItems: MAX_BATCH_ITEMS,
};

export const idsProperty: JsonSchema = {
  type: "array",
  description: "Several item ids, to act on many items in one call.",
  items: { type: "string", maxLength: 128 },
  maxItems: MAX_BATCH_ITEMS,
};

export function targetOf(args: Record<string, unknown>): Target {
  return {
    ...(typeof args.path === "string" ? { path: args.path } : {}),
    ...(typeof args.id === "string" ? { id: args.id } : {}),
  };
}

/** One target per path or id given through path, id, paths and ids. */
export function targetsOf(args: Record<string, unknown>): Target[] {
  const targets: Target[] = [];
  if (typeof args.path === "string") targets.push({ path: args.path });
  if (typeof args.id === "string") targets.push({ id: args.id });
  for (const path of (args.paths as string[] | undefined) ?? []) {
    targets.push({ path });
  }
  for (const id of (args.ids as string[] | undefined) ?? []) {
    targets.push({ id });
  }
  if (targets.length > MAX_BATCH_ITEMS) {
    throw new Error(`Give at most ${MAX_BATCH_ITEMS} items at once.`);
  }
  return targets;
}

export function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] };
}

export function formatFailures(failed: ItemFailure[]): string[] {
  if (failed.length === 0) return [];
  return [
    `${failed.length} could not be handled:`,
    ...failed
      .slice(0, 50)
      .map(
        (failure) =>
          `- ${printableMessage(failure.item)}: ${printableMessage(failure.error)}`,
      ),
    ...(failed.length > 50 ? [`- … and ${failed.length - 50} more`] : []),
  ];
}

/** A batch where nothing worked is an error, so the agent cannot miss it. */
export function batchResult(
  done: number,
  failed: ItemFailure[],
  lines: string[],
) {
  if (done === 0 && failed.length > 0) {
    throw new MultilineError(formatFailures(failed));
  }
  return text([...lines, ...formatFailures(failed)].join("\n"));
}

/**
 * One line of a listing. Two spaces and a parenthesis start the details;
 * a printed name never contains them.
 */
export function formatEntry(entry: VaultEntry, path: string | null): string {
  const label = labelOf({ path, name: entry.name });
  const details = [
    entry.type === "folder" ? "folder" : formatBytes(entry.size),
    `modified ${formatDate(entry.updatedAt)}`,
    `id ${printable(entry.id)}`,
  ];
  if (entry.state === "trashed") {
    details.push(
      entry.trashedAt ? `trashed ${formatDate(entry.trashedAt)}` : "in trash",
    );
  }
  if (entry.favorite) details.push("favorite");
  if (entry.shared) details.push("shared");
  if (entry.hasActiveShareLink) details.push("has link");
  if (entry.owner) details.push(`owner ${printable(entry.owner)}`);
  if (entry.unreadable) {
    details.push(`name unreadable: ${printableMessage(entry.unreadable)}`);
  }
  return `${entry.type === "folder" ? `${label}/` : label}  (${details.join(", ")})`;
}

export function formatDate(value: string): string {
  return printable(value.slice(0, 16).replace("T", " "));
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return "size unknown";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}
