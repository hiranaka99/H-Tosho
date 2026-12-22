import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { saveDoujinFeatures } from "./api/settings";
import { Loader2, LockKeyhole } from "lucide-react";
import {
  authStatus,
  login,
  logout as requestLogout,
  setup,
  type AuthStatus,
} from "./api/auth";
import {
  Button,
  Card,
  CardContent,
  ErrorState,
  Input,
  Label,
} from "../components/ui";
import { AuthContext } from "./appContexts";
import {
  createSingleFlight,
  prefetchLandingRouteData,
  writeAuthSessionHint,
} from "./authBootstrap";

export interface AuthContextValue extends AuthStatus {
  setDoujinFeatures: (enabled: boolean) => Promise<void>;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const [status, setStatus] = React.useState<AuthStatus | null>(null);
  const [error, setError] = React.useState("");

  const refresh = React.useMemo(
    () =>
      createSingleFlight(async () => {
        setError("");
        try {
          const fresh = await authStatus();
          writeAuthSessionHint(fresh.authenticated);
          if (!fresh.authenticated) {
            void qc.cancelQueries();
          }
          if (fresh.doujinFeatures === "on")
            prefetchLandingRouteData(qc, window.location.pathname, "gallery");
          setStatus(fresh);
        } catch (cause: unknown) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }),
    [qc]
  );

  React.useEffect(() => {
    const unauthorized = () => void refresh();
    window.addEventListener("htosho:unauthorized", unauthorized);
    return () =>
      window.removeEventListener("htosho:unauthorized", unauthorized);
  }, [refresh]);
  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const logout = React.useCallback(async () => {
    await requestLogout();
    writeAuthSessionHint(false);
    void qc.cancelQueries();
    qc.clear();
    setStatus({
      setupRequired: false,
      authenticated: false,
      username: null,
      doujinFeatures: null,
    });
  }, [qc]);
  const handleAuthenticated = React.useCallback((next: AuthStatus) => {
    writeAuthSessionHint(next.authenticated);
    setStatus(next);
  }, []);
  const setDoujinFeatures = React.useCallback(async (enabled: boolean) => {
    await saveDoujinFeatures(enabled);
    setStatus((current) =>
      current?.authenticated
        ? { ...current, doujinFeatures: enabled ? "on" : "off" }
        : current
    );
  }, []);
  const value = React.useMemo<AuthContextValue | null>(
    () => (status ? { ...status, refresh, logout, setDoujinFeatures } : null),
    [status, refresh, logout, setDoujinFeatures]
  );

  if (!status || !value) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        {error ? (
          <ErrorState
            title="Could not reach H-Tosho"
            description={error}
            onRetry={() => {
              void refresh();
            }}
          />
        ) : (
          <div className="flex items-center gap-2 text-muted">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        )}
      </div>
    );
  }

  if (!status.authenticated) {
    return (
      <AuthScreen
        setupRequired={status.setupRequired}
        showUsageNotice={status.showUsageNotice}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  return (
    <AuthContext.Provider value={value}>
      {status.doujinFeatures === "unanswered" ||
      status.doujinFeatures === null ? (
        <DoujinFeaturesQuestion />
      ) : (
        children
      )}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const value = React.useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}

function DoujinFeaturesQuestion() {
  const { setDoujinFeatures } = useAuth();
  const answer = useMutation({ mutationFn: setDoujinFeatures });
  return (
    <main className="flex h-full items-center justify-center overflow-y-auto p-4">
      <Card className="w-full max-w-md shadow-lg">
        <CardContent className="flex flex-col gap-4">
          <h1 className="text-xl font-semibold tracking-tight">
            Use doujinshi features?
          </h1>
          <p className="text-sm">
            These features show adult content. H-Tosho will contact gallery
            sites for recommendations, searches and downloads.
          </p>
          <p className="text-sm text-muted">
            You can match your library either way. Change your choice anytime in
            Settings → Sources.
          </p>
          {answer.error && (
            <p role="alert" className="text-sm text-danger">
              {answer.error.message}
            </p>
          )}
          <div className="flex gap-3">
            <Button
              className="flex-1"
              variant="outline"
              disabled={answer.isPending}
              onClick={() => answer.mutate(false)}
            >
              Keep off
            </Button>
            <Button
              className="flex-1"
              variant="outline"
              disabled={answer.isPending}
              onClick={() => answer.mutate(true)}
            >
              Turn on
            </Button>
          </div>
        </CardContent>
      </Card>
    </main>
  );
}

function AuthScreen({
  setupRequired,
  showUsageNotice,
  onAuthenticated,
}: {
  setupRequired: boolean;
  showUsageNotice?: boolean;
  onAuthenticated: (status: AuthStatus) => void;
}) {
  const [username, setUsername] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [confirmPassword, setConfirmPassword] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState("");

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (setupRequired && password !== confirmPassword) {
      setError("Passwords do not match");
      return;
    }
    setPending(true);
    setError("");
    try {
      const result = setupRequired
        ? await setup(username, password)
        : await login(username, password);
      onAuthenticated({ setupRequired: false, ...result });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="flex h-full min-h-0 items-center justify-center overflow-y-auto p-3 sm:p-4">
      <Card className="w-full max-w-md overflow-hidden shadow-lg">
        <div className="flex flex-col items-center gap-3 border-b border-border bg-surface-2/50 px-6 py-7 text-center">
          <img
            src="/h-tosho-icon.webp?v=4e877074"
            alt="H-Tosho"
            width={64}
            height={64}
            decoding="async"
            className="h-16 w-16 rounded-xl object-contain"
          />
          <div>
            <h1 className="text-xl font-semibold tracking-tight">
              {setupRequired ? "Set up H-Tosho" : "Welcome back"}
            </h1>
            <p className="mt-1 text-sm text-muted">
              {setupRequired
                ? "Create the account used to protect this installation."
                : "Sign in to manage your library."}
            </p>
          </div>
        </div>
        <CardContent>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              void submit(event);
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="auth-username">Username</Label>
              <Input
                id="auth-username"
                name="username"
                autoComplete="username"
                autoFocus
                required
                maxLength={100}
                value={username}
                onChange={(event) => setUsername(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="auth-password">Password</Label>
              <Input
                id="auth-password"
                name="password"
                type="password"
                autoComplete={
                  setupRequired ? "new-password" : "current-password"
                }
                required
                minLength={8}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            {setupRequired && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="auth-confirm-password">Confirm password</Label>
                <Input
                  id="auth-confirm-password"
                  name="confirmPassword"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={8}
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
              </div>
            )}
            {setupRequired && showUsageNotice && (
              <p className="text-sm text-muted">
                Anonymous usage reports are on. You can turn them off on Home.
              </p>
            )}
            {error && (
              <p
                role="alert"
                className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
              >
                {error}
              </p>
            )}
            <Button
              type="submit"
              size="lg"
              disabled={
                pending ||
                !username.trim() ||
                password.length < 8 ||
                (setupRequired && confirmPassword.length < 8)
              }
            >
              {pending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <LockKeyhole className="h-4 w-4" />
              )}
              {setupRequired ? "Create account" : "Sign in"}
            </Button>
            {!setupRequired && (
              <a
                href="https://github.com/hiranaka99/H-Tosho#reset-a-forgotten-password"
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 items-center self-center text-sm text-primary underline underline-offset-2 sm:min-h-0"
              >
                How to reset a forgotten password
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            )}
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
