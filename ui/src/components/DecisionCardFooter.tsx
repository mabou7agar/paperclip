import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { mainActionFirst, useSimpleDecision } from "./SimpleDecision";

/** Keeps a decision's task reference and its existing controls in one wrapping row. */
export function DecisionCardFooter({ leading, children, className }: {
  leading?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const simple = useSimpleDecision();
  if (simple) {
    // The card's own first line already links the task.
    return children ? <div data-decision-footer data-simple-actions className={className}>{mainActionFirst(children)}</div> : null;
  }
  return (
    <div data-decision-footer className={cn("flex flex-wrap items-center justify-between gap-x-4 gap-y-3", className)}>
      {leading ? <div className="min-w-0 flex-1 basis-48">{leading}</div> : null}
      {children ? <div data-decision-actions className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5 *:max-w-full">{children}</div> : null}
    </div>
  );
}
