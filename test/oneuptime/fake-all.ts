// The whole in-memory OneUptime for end-to-end tests: monitors with their owner and probe rows
// (fake-oneuptime.ts) and members, invites, on-call policies, rules and rule users
// (fake-policies-members.ts), behind one fetch. People and policy paths go to the second fake
// (it wins for /on-call-duty-policy/get-list); everything else to the first. Fake data only.

import type { FetchFn } from "../../src/core/http.js";
import { fakeOneUptime } from "./fake-oneuptime.js";
import { fakePeople } from "./fake-policies-members.js";

export function fakeOneUptimeAll() {
  const monitors = fakeOneUptime();
  const people = fakePeople();
  /** Every request, in order: method and path (without /api). */
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const fetch: FetchFn = async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/api/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (/^\/(team-member|on-call-duty-policy)/.test(path)) return people.fetch(input, init);
    return monitors.fetch(input, init);
  };
  /** Requests that write (anything but a GET or a get-list read). */
  const writes = () => calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/get-list"));
  return { fetch, calls, writes, monitors, people };
}
