import { useQueryClient } from "@tanstack/react-query";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { ApiError, signInWithCode } from "../api";
import { CheckIcon } from "./icons";

function waitText(seconds: number | undefined): string {
  if (seconds === undefined) {
    return "Try again later.";
  }
  if (seconds < 60) {
    return `Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
  }
  const minutes = Math.ceil(seconds / 60);
  return `Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

function errorText(error: unknown): string {
  if (error instanceof ApiError && error.status === 401) {
    return "Wrong code";
  }
  if (error instanceof ApiError && error.status === 429) {
    return `Too many attempts. ${waitText(error.retryAfter)}`;
  }
  return "Unable to sign in. Try again.";
}

/**
 * Access-code sign-in (`AUTH_MODE=code`): posts `{ code, remember }` to `/api/auth/code`, then asks
 * the session query again so the app loads in place (unsaved edits stay mounted).
 */
export function CodeSignInForm({
  className = "",
  focusOnMount = false,
}: {
  className?: string;
  /** Moves focus to the code field on mount (set when the user opened the form explicitly). */
  focusOnMount?: boolean;
}) {
  const queryClient = useQueryClient();
  const fieldId = useId();
  const fieldRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusOnMount) fieldRef.current?.focus();
  }, [focusOnMount]);
  const [code, setCode] = useState("");
  const [remember, setRemember] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || code === "") {
      return;
    }
    setPending(true);
    setError(null);
    try {
      await signInWithCode(code, remember);
      setCode("");
      await queryClient.invalidateQueries({ queryKey: ["session"] });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <form className={`space-y-3 ${className}`} onSubmit={(event) => void handleSubmit(event)}>
      <div className="space-y-1">
        <label
          htmlFor={fieldId}
          className="block text-sm font-medium text-neutral-800 dark:text-neutral-100"
        >
          Access code
        </label>
        <input
          ref={fieldRef}
          id={fieldId}
          type="password"
          autoComplete="current-password"
          required
          value={code}
          onChange={(event) => setCode(event.target.value)}
          className="w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100"
        />
      </div>
      <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-300">
        <Checkbox
          checked={remember}
          onCheckedChange={(next) => setRemember(next === true)}
          className="flex size-4 shrink-0 items-center justify-center rounded border border-neutral-300 bg-white text-white transition-colors hover:border-neutral-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 data-checked:border-blue-600 data-checked:bg-blue-600 dark:border-neutral-600 dark:bg-neutral-900 dark:hover:border-neutral-500 dark:data-checked:border-blue-500 dark:data-checked:bg-blue-500"
        >
          <CheckboxIndicator className="flex items-center justify-center">
            <CheckIcon aria-hidden="true" className="size-3" strokeWidth={2.5} />
          </CheckboxIndicator>
        </Checkbox>
        Remember me
      </label>
      {error !== null && (
        <p
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
          role="alert"
        >
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={pending}
        className="flex w-full items-center justify-center rounded-lg bg-neutral-900 px-4 py-2.5 text-sm font-medium text-white shadow-xs transition-colors hover:bg-neutral-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-60 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
      >
        Sign in
      </button>
    </form>
  );
}
