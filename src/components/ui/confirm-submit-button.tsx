"use client";

import * as React from "react";
import { Button } from "./button";
import { useConfirm } from "./dialog";

/**
 * Submit button for a server-action <form> that asks first. Destructive
 * one-click buttons (Delete next to Archive) were the easiest slip in the app.
 */
export function ConfirmSubmitButton({
  title,
  description,
  confirmLabel = "Hapus",
  children,
  ...props
}: React.ComponentProps<typeof Button> & {
  title: string;
  description?: string;
  confirmLabel?: string;
}) {
  const confirm = useConfirm();
  return (
    <Button
      type="submit"
      {...props}
      onClick={async (e) => {
        const form = e.currentTarget.form;
        e.preventDefault();
        if (form && (await confirm({ title, description, confirmLabel, destructive: true }))) {
          form.requestSubmit();
        }
      }}
    >
      {children}
    </Button>
  );
}
