import { useState } from "react";
import type { ReactNode } from "react";
import { Button, Dialog, ErrorText, TextField } from "./ui";

/**
 * "Type the name to confirm" delete dialog, for things that cannot be brought back (saved
 * credentials). The Delete button only works once the typed text matches `name` exactly.
 */
export function ConfirmDeleteDialog({
  name,
  title,
  children,
  pending,
  error,
  onConfirm,
  onClose,
}: {
  name: string;
  title: string;
  children?: ReactNode;
  pending: boolean;
  error: unknown;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  const close = () => {
    setTyped("");
    onClose();
  };
  return (
    <Dialog open title={title} onClose={close}>
      <div className="space-y-3 text-sm" data-testid="confirm-delete">
        {children}
        <TextField
          label={`Type ${name} to confirm`}
          value={typed}
          autoComplete="off"
          onChange={(e) => {
            setTyped(e.target.value);
          }}
        />
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="danger" disabled={typed !== name || pending} onClick={onConfirm}>
            {pending ? "Deleting…" : "Delete"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
