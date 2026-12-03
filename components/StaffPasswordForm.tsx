"use client";

import { useActionState } from "react";
import { changeStaffPassword } from "@/app/actions/users";
import { Field } from "@/components/ui";
import { btn } from "@/lib/styles";

// Opens under a staff row on the Users page: the owner types a new password twice.
export function StaffPasswordForm({ userId }: { userId: number }) {
  const [state, action, pending] = useActionState(changeStaffPassword.bind(null, userId), undefined);

  return (
    <details className="group">
      <summary className={`${btn("secondary", "sm")} cursor-pointer list-none`}>Change password</summary>
      <form action={action} className="mt-3 w-64 space-y-3 text-left">
        <Field label="New password (8+ characters)" name="password" type="password" autoComplete="new-password" minLength={8} required />
        <Field label="Type it again" name="confirm" type="password" autoComplete="new-password" minLength={8} required />

        {state?.error && <p role="alert" className="text-sm text-bad">{state.error}</p>}
        {state?.success && <p role="status" className="text-sm text-ok">{state.success}</p>}

        <button type="submit" disabled={pending} className={btn("primary", "sm")}>
          {pending ? "Saving..." : "Save new password"}
        </button>
      </form>
    </details>
  );
}
