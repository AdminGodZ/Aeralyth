/**
 * Dragging files and folders inside the file list. The dragged ids travel in
 * a private data type, so a drag never looks like files from the computer and
 * other pages cannot read it. Drop targets outside the list (the folder path)
 * hand the drop back to the list through a window event.
 */

export const MOVE_DRAG_TYPE = "application/x-aeralyth-move";
export const MOVE_DROP_EVENT = "aeralyth:move-drop";

export type MoveDropDetail = {
  ids: string[];
  /** The folder to move into, or null for the top level. */
  destinationId: string | null;
};

type DragData = Pick<DataTransfer, "types" | "getData">;

export function writeMoveDrag(dataTransfer: DataTransfer, ids: string[]): void {
  dataTransfer.effectAllowed = "move";
  dataTransfer.setData(MOVE_DRAG_TYPE, JSON.stringify(ids));
}

/** Whether a drag carries items from the file list (readable while dragging). */
export function isMoveDrag(dataTransfer: DragData | null): boolean {
  return Boolean(
    dataTransfer && [...dataTransfer.types].includes(MOVE_DRAG_TYPE),
  );
}

/** The dragged ids, readable only on drop; null for any other drag. */
export function readMoveDrag(dataTransfer: DragData | null): string[] | null {
  if (!isMoveDrag(dataTransfer)) return null;
  try {
    const ids: unknown = JSON.parse(
      dataTransfer?.getData(MOVE_DRAG_TYPE) ?? "",
    );
    if (
      Array.isArray(ids) &&
      ids.length > 0 &&
      ids.every((id) => typeof id === "string" && id.length > 0)
    ) {
      return ids;
    }
  } catch {
    // A malformed payload is treated like any other foreign drag.
  }
  return null;
}

export function dispatchMoveDrop(detail: MoveDropDetail): void {
  window.dispatchEvent(new CustomEvent(MOVE_DROP_EVENT, { detail }));
}
