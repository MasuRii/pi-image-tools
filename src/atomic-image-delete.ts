import { Editor } from "@earendil-works/pi-tui";

const PATCH_FLAG = Symbol.for("pi-image-tools.atomic-image-delete");
const IMAGE_ATTACHMENT_MARKER_REGEX = /\[[^\]\s]+ Image Attached\]/g;

type EditorWithInternals = {
  state: {
    lines: string[];
    cursorLine: number;
    cursorCol: number;
  };
  lastAction: unknown;
  exitHistoryBrowsing: () => void;
  pushUndoSnapshot: () => void;
  setCursorCol: (col: number) => void;
  getText: () => string;
  onChange?: (text: string) => void;
};

type EditorPrototype = {
  handleBackspace: (this: EditorWithInternals) => void;
  handleForwardDelete: (this: EditorWithInternals) => void;
  [PATCH_FLAG]?: boolean;
};

type MarkerSpan = {
  start: number;
  end: number;
};

function findImageMarkerBeforeCursor(line: string, cursor: number): MarkerSpan | null {
  for (const match of line.matchAll(IMAGE_ATTACHMENT_MARKER_REGEX)) {
    const start = match.index;
    const end = start + match[0].length;
    if (cursor > start && cursor <= end) {
      return { start, end };
    }
  }

  return null;
}

function findImageMarkerAfterCursor(line: string, cursor: number): MarkerSpan | null {
  for (const match of line.matchAll(IMAGE_ATTACHMENT_MARKER_REGEX)) {
    const start = match.index;
    const end = start + match[0].length;
    if (cursor >= start && cursor < end) {
      return { start, end };
    }
  }

  return null;
}

function deleteMarkerSpan(editor: EditorWithInternals, marker: MarkerSpan): void {
  editor.pushUndoSnapshot();

  const line = editor.state.lines[editor.state.cursorLine] || "";
  editor.state.lines[editor.state.cursorLine] = line.slice(0, marker.start) + line.slice(marker.end);
  editor.setCursorCol(marker.start);

  if (editor.onChange) {
    editor.onChange(editor.getText());
  }
}

export function installAtomicImageDeletePatch(): void {
  const prototype = Editor.prototype as unknown as EditorPrototype;
  if (prototype[PATCH_FLAG]) {
    return;
  }

  const originalBackspace = prototype.handleBackspace;
  const originalForwardDelete = prototype.handleForwardDelete;

  prototype.handleBackspace = function patchedHandleBackspace(this: EditorWithInternals): void {
    const line = this.state.lines[this.state.cursorLine] || "";
    const marker = findImageMarkerBeforeCursor(line, this.state.cursorCol);
    if (!marker) {
      originalBackspace.call(this);
      return;
    }

    this.exitHistoryBrowsing();
    this.lastAction = null;
    deleteMarkerSpan(this, marker);
  };

  prototype.handleForwardDelete = function patchedHandleForwardDelete(this: EditorWithInternals): void {
    const line = this.state.lines[this.state.cursorLine] || "";
    const marker = findImageMarkerAfterCursor(line, this.state.cursorCol);
    if (!marker) {
      originalForwardDelete.call(this);
      return;
    }

    this.exitHistoryBrowsing();
    this.lastAction = null;
    deleteMarkerSpan(this, marker);
  };

  prototype[PATCH_FLAG] = true;
}
