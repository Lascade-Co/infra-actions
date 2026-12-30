/**
 * The order of the writes. make: a staging Worker. gate: logins. reach: a staging address into WARP. attach and detach:
 * hostnames. keep: a placeholder record on a name that was detached. unreach: a staging address out of WARP. remove: logins no longer needed.
 */
export const PHASE = { make: 10, gate: 20, reach: 25, attach: 30, detach: 40, keep: 42, unreach: 45, remove: 50 } as const;
