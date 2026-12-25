import { Check, ChevronRight, Compass, Copy, RotateCw, TriangleAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import { isRouteErrorResponse, Link, useLocation, useNavigate, useRouteError } from "react-router";
import { EmptyState } from "@/components/empty-state";
import { Logo } from "@/components/logo";
import { Button } from "@/components/ui/button";

export function NotFoundPage() {
  return (
    <EmptyState
      icon={Compass}
      title="Page not found"
      description="The page you're looking for doesn't exist or was moved."
      action={
        <Button asChild>
          <Link to="/">Go to Overview</Link>
        </Button>
      }
      className="py-32"
    />
  );
}

/** For entity pages whose id doesn't resolve (deleted account, unknown bot). */
export function EntityNotFound({ what, backTo, backLabel }: { what: string; backTo: string; backLabel: string }) {
  return (
    <EmptyState
      icon={Compass}
      title={`${what} not found`}
      description={`This ${what.toLowerCase()} doesn't exist or was removed.`}
      action={
        <Button variant="outline" asChild>
          <Link to={backTo}>{backLabel}</Link>
        </Button>
      }
      className="py-32"
    />
  );
}

/* ---------------------------------------------------------------- error boundaries */

interface ErrorInfo {
  title: string;
  description: string;
  /** Technical text for the details disclosure (message + stack). */
  details?: string;
  /** A lazy chunk failed to download (usually a redeploy): only a reload helps. */
  chunk: boolean;
}

function describeError(error: unknown): ErrorInfo {
  if (isRouteErrorResponse(error)) {
    return {
      title: `${error.status} ${error.statusText || "Error"}`,
      description: "The request for this page failed.",
      details: typeof error.data === "string" ? error.data : JSON.stringify(error.data, null, 2),
      chunk: false,
    };
  }
  if (error instanceof Error) {
    const chunk = /dynamically imported module|Importing a module script|Failed to fetch dynamically/i.test(
      error.message,
    );
    return {
      title: chunk ? "This page couldn't load" : "Something went wrong",
      description: chunk
        ? "Part of the app failed to download — usually because a newer version was deployed. Reload to get it."
        : "An unexpected error stopped this screen from rendering. Your bots keep running; nothing was changed.",
      details: [`${error.name}: ${error.message}`, error.stack?.split("\n").slice(1).join("\n")]
        .filter(Boolean)
        .join("\n"),
      chunk,
    };
  }
  return {
    title: "Something went wrong",
    description: "An unexpected error stopped this screen from rendering.",
    details: String(error),
    chunk: false,
  };
}

function ErrorDetails({ details }: { details: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(details).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <details className="group mt-5 w-full rounded-[10px] border bg-panel text-left">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1 pr-1 pl-3 text-[12.5px] text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
        <span className="flex-1 py-1">Technical details</span>
        <Button
          variant="ghost"
          size="sm"
          className="hidden h-7 px-2 group-open:inline-flex"
          onClick={(e) => {
            e.preventDefault();
            copy();
          }}
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </summary>
      <pre className="max-h-56 overflow-auto border-t px-3 py-2.5 font-mono text-[11.5px] leading-relaxed break-words whitespace-pre-wrap text-secondary-text">
        {details}
      </pre>
    </details>
  );
}

function ErrorPanel({ info, actions }: { info: ErrorInfo; actions: ReactNode }) {
  return (
    <div role="alert" className="flex w-full max-w-[460px] flex-col items-center text-center">
      <div className="mb-4 flex size-10 items-center justify-center rounded-[10px] border border-loss-border bg-loss-bg text-loss-text">
        <TriangleAlert className="size-[18px]" />
      </div>
      <h1 className="text-[17px] font-semibold tracking-[-0.01em]">{info.title}</h1>
      <p className="mt-1.5 max-w-sm text-[13px] leading-relaxed text-muted-foreground">{info.description}</p>
      <div className="mt-5 flex items-center gap-2">{actions}</div>
      {info.details && !info.chunk && <ErrorDetails details={info.details} />}
    </div>
  );
}

/**
 * Page-level boundary: a page crashed or its chunk failed to load. Rendered inside the shell, so the
 * sidebar and top bar stay usable. Navigating anywhere clears the error.
 */
export function RouteError() {
  const error = useRouteError();
  const navigate = useNavigate();
  const location = useLocation();
  if (isRouteErrorResponse(error) && error.status === 404) return <NotFoundPage />;
  const info = describeError(error);
  return (
    <div className="flex justify-center px-4 py-24">
      <ErrorPanel
        info={info}
        actions={
          info.chunk ? (
            <Button onClick={() => window.location.reload()}>
              <RotateCw className="size-4" /> Reload
            </Button>
          ) : (
            <>
              <Button variant="outline" asChild>
                <Link to="/">Go to Overview</Link>
              </Button>
              <Button onClick={() => void navigate(location, { replace: true })}>
                <RotateCw className="size-4" /> Try again
              </Button>
            </>
          )
        }
      />
    </div>
  );
}

/** App-level boundary: the shell itself (top bar, sidebar, search) or the login screen crashed. */
export function AppError() {
  const error = useRouteError();
  const info = describeError(error);
  return (
    <div className="flex min-h-dvh flex-col bg-background px-4">
      <div className="flex items-center gap-2.5 py-5 sm:px-4">
        <Logo />
      </div>
      <div className="flex flex-1 items-start justify-center pt-[14vh] pb-16">
        <ErrorPanel
          info={info}
          actions={
            <>
              {!info.chunk && (
                <Button variant="outline" asChild>
                  {/* A full page load, so a broken in-memory state can't crash the next screen too. */}
                  <a href="/">Go to Overview</a>
                </Button>
              )}
              <Button onClick={() => window.location.reload()}>
                <RotateCw className="size-4" /> Reload
              </Button>
            </>
          }
        />
      </div>
    </div>
  );
}
