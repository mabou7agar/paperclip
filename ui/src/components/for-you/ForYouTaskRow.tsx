import type { ReactNode } from "react";
import { Link } from "@/lib/router";

/** A task in a For you list: a picture, one sentence, and a quieter second line. The whole row opens it. */
export function ForYouTaskRow({ to, leading, title, detail }: {
  to: string;
  leading: ReactNode;
  title: ReactNode;
  detail: ReactNode;
}) {
  return (
    <li>
      <Link
        to={to}
        disableIssueQuicklook
        className="flex min-h-14 items-start gap-3 px-4 py-3 outline-none hover:bg-accent focus-visible:ring-(length:--rad-3) focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="flex h-5 shrink-0 items-center">{leading}</span>
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="line-clamp-2 text-sm text-foreground wrap-anywhere">{title}</span>
          <span className="block text-xs text-muted-foreground wrap-anywhere">{detail}</span>
        </span>
      </Link>
    </li>
  );
}

export function ForYouList({ children }: { children: ReactNode }) {
  return <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">{children}</ul>;
}
