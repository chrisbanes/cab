import { useEffect } from "react";
import type { AssistantClient } from "./assistant-api.js";

const threadPath = /^\/threads\/[0-9a-f-]{36}$/;

/**
 * Records the operator's looks while signed in (`csrfToken` set): each visit to Today, and each
 * return to its tab; and a thread opened from an alert, once, after which `from=alert` leaves
 * the address so a reload is not another alert look.
 */
export function useLooks(
  client: AssistantClient,
  csrfToken: string | null,
  pathname: string,
  visit: number,
) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: each visit, even to the same address, is a look.
  useEffect(() => {
    if (!csrfToken) return;
    if (threadPath.test(pathname)) {
      // The live address, not the rendered one: it has already lost `from` once recorded.
      const params = new URLSearchParams(window.location.search);
      if (params.get("from") !== "alert") return;
      params.delete("from");
      const rest = params.toString();
      window.history.replaceState(
        window.history.state,
        "",
        rest ? `${pathname}?${rest}` : pathname,
      );
      void client.look("thread", true, csrfToken);
      return;
    }
    // Signed in, `/` and `/login` show Today too, as does a question's own address.
    if (
      !["/", "/today", "/login"].includes(pathname) &&
      !/^\/today\/[0-9a-f-]{36}$/.test(pathname)
    )
      return;
    // A tab loaded or focused in the background is not a look until it is shown.
    const shown = () => {
      if (document.visibilityState === "visible")
        void client.look("today", false, csrfToken);
    };
    shown();
    window.addEventListener("focus", shown);
    document.addEventListener("visibilitychange", shown);
    return () => {
      window.removeEventListener("focus", shown);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [client, csrfToken, pathname, visit]);
}
