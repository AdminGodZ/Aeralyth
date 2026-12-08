"use client";

import { LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DEFAULT_NEW_ITEM_NAME,
  type NewItemKind,
  newTextFileSizeError,
} from "@/features/vault/new-item";
import {
  getItemNameError,
  normalizeItemName,
} from "@/features/vault/vault-rename";

/**
 * Names a new folder, or names and writes a new text file. `onCreate`
 * resolves once the item exists; a rejection keeps the dialog open with its
 * message, so nothing typed is lost.
 */
export function NewItemDialog({
  kind,
  onCreate,
  onClose,
}: {
  kind: NewItemKind;
  onCreate(name: string, content: string): Promise<void>;
  onClose(): void;
}) {
  const [name, setName] = useState(DEFAULT_NEW_ITEM_NAME[kind]);
  const [content, setContent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const isText = kind === "text";

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const validation =
      getItemNameError(name) ?? (isText ? newTextFileSizeError(content) : null);
    if (validation) {
      setError(validation);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onCreate(normalizeItemName(name), content);
      onClose();
    } catch (failure) {
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : `The ${isText ? "file" : "folder"} could not be created.`,
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent
        className={isText ? "sm:max-w-2xl" : undefined}
        onOpenAutoFocus={(event) => {
          const input = inputRef.current;
          if (!input) return;
          event.preventDefault();
          input.focus();
          // Select the name without its extension, as file managers do.
          const dot = isText ? input.value.lastIndexOf(".") : -1;
          input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
        }}
      >
        <form className="grid gap-6" onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>{isText ? "New text file" : "New folder"}</DialogTitle>
            <DialogDescription>
              {isText
                ? "Write the file here. It is encrypted before it leaves this device."
                : "The folder name is encrypted before it leaves this device."}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor="new-item-name">Name</Label>
              <Input
                id="new-item-name"
                ref={inputRef}
                value={name}
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "new-item-error" : undefined}
                onChange={(event) => {
                  setName(event.target.value);
                  setError(null);
                }}
              />
            </div>
            {isText ? (
              <div className="grid gap-2">
                <Label htmlFor="new-item-content">Contents</Label>
                <textarea
                  id="new-item-content"
                  value={content}
                  spellCheck={false}
                  disabled={saving}
                  rows={14}
                  className="min-h-48 w-full resize-y rounded-[12px] border border-transparent bg-input/50 px-3 py-2 font-mono text-sm leading-relaxed outline-none transition-colors duration-200 placeholder:text-muted-foreground focus-visible:border-primary disabled:cursor-not-allowed disabled:opacity-50"
                  placeholder="Start typing…"
                  onChange={(event) => {
                    setContent(event.target.value);
                    setError(null);
                  }}
                  onKeyDown={(event) => {
                    // Cmd/Ctrl+Enter saves, as in most editors.
                    if (
                      event.key === "Enter" &&
                      (event.metaKey || event.ctrlKey)
                    ) {
                      event.preventDefault();
                      event.currentTarget.form?.requestSubmit();
                    }
                  }}
                />
              </div>
            ) : null}
            {error ? (
              <p
                id="new-item-error"
                role="alert"
                className="text-sm text-destructive"
              >
                {error}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? (
                <LoaderCircle
                  className="size-4 animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              {saving ? "Creating…" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
