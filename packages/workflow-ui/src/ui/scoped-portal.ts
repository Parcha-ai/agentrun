import { useEffect, useRef } from "react";

/** The class a host puts on an element around the views: dist/styles.css's rules apply under it alone. */
export const ROOT_CLASS = "agentrun-wf";
const PORTAL_ROOT_ID = "agentrun-wf-portal-root";

/** A ref to one `.agentrun-wf` element at the end of the document's body, made the first time a view needs it. A
 *  picker's list floats above the page through a Headless UI portal, outside the host's element. Rendered here, the
 *  target of a Portal.Group (Headless UI's one export of its portal group), the scoped stylesheet reaches it as it
 *  reaches the views. */
export function useScopedPortalRoot() {
  const target = useRef<HTMLElement | null>(null);
  useEffect(() => {
    let root = document.getElementById(PORTAL_ROOT_ID);
    if (!root) {
      root = document.createElement("div");
      root.id = PORTAL_ROOT_ID;
      root.className = ROOT_CLASS;
      document.body.appendChild(root);
    }
    target.current = root;
  }, []);
  return target;
}
