"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { EyeIcon, EyeOffIcon, ServerIcon, TerminalIcon } from "lucide-react";

import { GithubMark } from "@/components/github-mark";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSeparator,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { peerBridge } from "@/lib/native-client";
import { cn } from "@/lib/utils";

const noChange = () => () => {};

// The boot screen brings the client cache and the shell's skeleton with it --
// the shell's business, not the sign-in form's. It is fetched while the form
// is being filled in, and drawn as a bare background on the rare submit that
// beats it.
const loadBootScreen = () => import("@/components/boot-screen");
const BootScreen = dynamic(() => loadBootScreen().then((m) => m.BootScreen), {
  ssr: false,
  loading: () => <div className="bg-background fixed inset-0 z-50" aria-busy="true" />,
});

export function LoginForm({ className, ...props }: React.ComponentProps<"div">) {
  const next = useSearchParams().get("next");
  const [signedIn, setSignedIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => {
    void loadBootScreen().catch(() => {});
  }, []);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setPending(true);

    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The session arrives as an HttpOnly cookie, so it is never readable
        // from JavaScript -- including by anything injected into this page.
        credentials: "include",
        body: JSON.stringify({
          email: String(form.get("email") ?? ""),
          password: String(form.get("password") ?? ""),
        }),
      });

      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        // A 5xx with no JSON body comes from the Next proxy, not the API: the
        // API server is down, which no retry of the password will fix.
        setError(
          body.error ??
            (response.status >= 500
              ? "Could not reach the server. Is it running?"
              : "Could not sign in. Please try again."),
        );
        return;
      }

      // A new device the approval gate holds back waits on its own page,
      // reached with a full load: the shell has nothing to show it yet.
      const result = (await response.json().catch(() => ({}))) as { pending?: boolean };
      if (result.pending) {
        window.location.assign("/approve-device");
        return;
      }
      // The boot screen opens the first page.
      setSignedIn(true);
    } catch {
      setError("Could not reach the server. Is it running?");
    } finally {
      setPending(false);
    }
  }

  // In UCCH Native the address is the person's own choice, and there is no address bar to see it in.
  const server = useSyncExternalStore(noChange, () => peerBridge()?.server, () => undefined);

  if (signedIn) return <BootScreen next={next} />;

  return (
    <div className={cn("flex flex-col gap-6", className)} {...props}>
      <form onSubmit={onSubmit}>
        <FieldGroup>
          <div className="flex flex-col items-center gap-2 text-center">
            <div className="flex size-9 items-center justify-center rounded-md border">
              <TerminalIcon className="size-5" />
            </div>
            <h1 className="text-xl font-bold">Sign in to UCCH</h1>
            <FieldDescription>Ultra Chill Coding Harness</FieldDescription>
          </div>

          {server && (
            <div className="bg-muted/40 flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
              <ServerIcon className="text-muted-foreground size-4 shrink-0" aria-hidden />
              <p className="min-w-0 flex-1 break-words">
                <span className="text-muted-foreground">Lead server:</span> {window.location.host}
              </p>
              <Button type="button" variant="ghost" size="sm" onClick={() => void server.change()}>
                Change
              </Button>
            </div>
          )}

          <Field>
            <FieldLabel htmlFor="email">Username or email</FieldLabel>
            <Input
              id="email"
              name="email"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              disabled={pending}
            />
          </Field>

          <Field>
            <FieldLabel htmlFor="password">Password</FieldLabel>
            <div className="relative">
              <Input
                id="password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                required
                disabled={pending}
                className="pr-9"
              />
              {/* Plain <button> rather than <Button>: this sits inside the
                  input and needs no variant chrome. `type="button"` keeps it
                  from submitting the form. */}
              <button
                type="button"
                onClick={() => setShowPassword((visible) => !visible)}
                disabled={pending}
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
                className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-lg text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              >
                {showPassword ? (
                  <EyeOffIcon className="size-4" aria-hidden="true" />
                ) : (
                  <EyeIcon className="size-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </Field>

          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}

          <Field>
            <Button type="submit" disabled={pending}>
              {pending ? "Signing in…" : "Sign in"}
            </Button>
          </Field>

          <FieldSeparator>Or</FieldSeparator>

          <Field>
            {/* A real navigation rather than fetch: the OAuth route redirects
                to github.com, which no cross-origin fetch may follow.

                `nativeButton={false}` is required because this renders an
                <a>. Base UI assumes a native <button> otherwise, and an
                anchor silently loses button semantics. `type` is omitted for
                the same reason -- it means nothing on an anchor. */}
            <Button
              variant="outline"
              nativeButton={false}
              render={<a href="/api/auth/github" />}
            >
              <GithubMark className="size-4" />
              Continue with GitHub
            </Button>
          </Field>
        </FieldGroup>
      </form>
    </div>
  );
}
