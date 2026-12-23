import type { ReactNode } from "react";
import { errorMessage } from "../api/client";
import { Dialog } from "./Dialog";
import { Button, Notice } from "./ui";

export function ConfirmDialog({ open, title, children, confirmLabel, danger, busy, error, onConfirm, onClose }: {
  open: boolean; title: string; children: ReactNode; confirmLabel: string; danger?: boolean; busy?: boolean; error?: unknown; onConfirm: () => void; onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      title={title}
      onClose={onClose}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant={danger ? "danger" : "primary"} busy={busy} onClick={onConfirm}>{confirmLabel}</Button>
      </>}
    >
      <div>{children}</div>
      {error ? <Notice tone="danger">{errorMessage(error)}</Notice> : null}
    </Dialog>
  );
}
