import type { ReactNode } from "react";

/** One titled part of the For you screen; the heading names the region for screen readers. */
export function ForYouSection({
  id,
  title,
  count,
  action,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h2 id={id} tabIndex={-1} className="scroll-mt-20 text-base font-semibold text-foreground outline-none">
          {title}
          {count ? <span className="ml-2 tabular-nums text-muted-foreground">{count}</span> : null}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** The quiet line a part shows when it has nothing to list. */
export function ForYouNote({ children }: { children: ReactNode }) {
  return <p className="rounded-xl border border-border bg-card px-4 py-4 text-sm text-muted-foreground">{children}</p>;
}
