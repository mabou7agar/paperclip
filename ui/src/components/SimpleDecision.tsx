import { Children, createContext, Fragment, isValidElement, useContext, type ReactNode } from "react";

/**
 * The plainest form of the compact decision card, for the For you screen: no
 * inset panel, no record labels, the main action first. The resolvers and the
 * shared card parts read it, so there is one implementation of every decision
 * and nothing changes for a page that does not ask for this form.
 */
const SimpleDecisionContext = createContext(false);

export function SimpleDecision({ children }: { children: ReactNode }) {
  return <SimpleDecisionContext.Provider value><div data-simple-decision>{children}</div></SimpleDecisionContext.Provider>;
}

export const useSimpleDecision = () => useContext(SimpleDecisionContext);

function flatten(nodes: ReactNode): ReactNode[] {
  return Children.toArray(nodes).flatMap((node) =>
    isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment ? flatten(node.props.children) : [node]);
}

/** Compact cards list the main action last; here it is read, focused and shown first. */
export function mainActionFirst(actions: ReactNode): ReactNode[] {
  return flatten(actions).reverse();
}
