/**
 * The order of the writes. make: a staging Worker. gate: logins. key: a staging Worker's key (keys.ts). reach: a staging address into WARP. attach and detach:
 * hostnames. keep: a placeholder record on a name that was detached. unreach: a staging address out of WARP. remove: logins no longer needed. unkey: keys
 * no list names any more, after every login.
 */
export const PHASE = { make: 10, gate: 20, key: 22, reach: 25, attach: 30, detach: 40, keep: 42, unreach: 45, remove: 50, unkey: 55 } as const;
