import { Button } from "@/components/ui/button";

/**
 * Loads this page again as a full document. An access proxy in front of the
 * site answers that with its login page and returns here afterwards; an in-app
 * navigation would never reach the proxy. Without the hash, or the browser
 * would only scroll.
 */
export function SignInAgainLink() {
  return (
    <Button asChild size="sm" className="min-h-11">
      <a href={`${window.location.pathname}${window.location.search}`}>Sign in again</a>
    </Button>
  );
}
