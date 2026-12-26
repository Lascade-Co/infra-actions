// Live answers from /api/*, refreshed while the page is being looked at. The last answer for an address is kept, so
// going back to a page shows it at once.
import { useEffect, useState } from "preact/hooks";
import type { Part } from "./types";

export type Live<T> = { state: "loading" } | { state: "ready"; data: T } | { state: "off" | "failed"; message: string };

const REFRESH = 60_000;
const answers = new Map<string, Live<unknown>>();

async function load(path: string): Promise<Live<unknown>> {
  try {
    const res = await fetch(path, { headers: { accept: "application/json" } });
    // Signed out, Access answers with its login page; a site with no backend (local dev) with this page.
    if (!res.headers.get("content-type")?.includes("json")) {
      return res.redirected ? { state: "failed", message: "Your sign-in has expired. Reload the page." } : { state: "off", message: "Live data is not available here." };
    }
    const body = (await res.json()) as { error?: string };
    if (res.ok) return { state: "ready", data: body };
    return { state: res.status === 503 ? "off" : "failed", message: body.error ?? "Live data could not be read." };
  } catch {
    return { state: "failed", message: "This site can't be reached. Check your connection." };
  }
}

/** null: nothing to ask. */
export function useLive<T>(path: string | null): Live<T> {
  const [shown, setShown] = useState<{ path: string | null; live: Live<unknown> }>({ path: null, live: { state: "loading" } });
  useEffect(() => {
    if (path === null) return;
    let gone = false;
    const refresh = async () => {
      const live = await load(path);
      const held = answers.get(path);
      // One failed refresh does not wipe good numbers off the page.
      if (live.state !== "failed" || held?.state !== "ready") answers.set(path, live);
      if (!gone) setShown({ path, live: answers.get(path)! });
    };
    void refresh();
    const timer = setInterval(() => document.visibilityState === "visible" && void refresh(), REFRESH);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [path]);
  if (path === null) return { state: "loading" };
  return (shown.path === path ? shown.live : (answers.get(path) ?? { state: "loading" })) as Live<T>;
}

/** One panel inside an answer, as if it had been asked for alone. */
export function panel<T>(live: Live<Part<T>>): Live<T> {
  if (live.state !== "ready") return live;
  const p = live.data;
  return p.ok ? { state: "ready", data: p.data } : { state: p.why, message: p.message };
}
export const usePanel = <T,>(path: string | null): Live<T> => panel(useLive<Part<T>>(path));
export const pick = <T, U>(live: Live<T>, f: (data: T) => U): Live<U> => (live.state === "ready" ? { state: "ready", data: f(live.data) } : live);
export const dataOf = <T,>(live: Live<T>): T | undefined => (live.state === "ready" ? live.data : undefined);
