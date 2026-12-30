// How monitoring finds the OneUptime ids it pages through. The coordinator needs a complete
// set of incident severity, alert severity and policy ids, never a fallback.
import type { Severity } from "../monitoring/types.js";

// Keep the routing contract usable in the Worker without importing the Node API client.
interface NamedSeverity { id: string; name: string }
export type RoutingIds = Record<Severity, { severityId: string; alertSeverityId: string; policyId: string }>;

export interface OneUptimeRefs {
  /** The on-call policy of an owner set (DesiredDroplet.ownerSetId); undefined = policy not created yet. */
  policyIdForSet(ownerSetId: string): string | undefined;
  /** The project user of an owner (lowercase email); undefined = not a project member yet. */
  userIdForEmail(email: string): string | undefined;
  monitoringIds(ownerSetId: string): RoutingIds | undefined;
  /** The users who own that set's incidents in OneUptime (sorted ids); undefined = not known. Never needed to page. */
  ownerUserIds?(ownerSetId: string): readonly string[] | undefined;
}

export function policyKeys(setId: string): Record<Severity, string> {
  return { critical: setId, major: `${setId}:major`, minor: `${setId}:minor` };
}

// Match the delivery adapter's URL-safe OneUptime ID grammar, including its length bound.
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export function distinctRoutingIds(ids: readonly string[]): boolean {
  return ids.every((id) => typeof id === "string" && ID.test(id)) && new Set(ids.map((id) => id.toLowerCase())).size === ids.length;
}

/** Accept exact project labels and model-qualified defaults, never sort order. */
function labels(rows: readonly NamedSeverity[], model: "alert" | "incident") {
  const found: Partial<Record<Severity, string>> = {};
  for (const row of rows) {
    if (typeof row.name !== "string" || !row.name.trim()) return undefined;
    const name = row.name.trim().toLowerCase();
    for (const level of ["critical", "major", "minor"] as const) {
      if (name !== level && name !== `${level} ${model}`) continue;
      if (found[level]) return undefined;
      found[level] = row.id;
    }
  }
  const { critical, major, minor } = found;
  return critical && major && minor ? { critical, major, minor } : undefined;
}

export function severityIds(severities: readonly NamedSeverity[], alertSeverities: readonly NamedSeverity[] = []) {
  if (!distinctRoutingIds([...severities, ...alertSeverities].map((row) => row.id))) return undefined;
  const incident = labels(severities, "incident");
  const alert = labels(alertSeverities, "alert");
  return incident && alert ? { incident, alert, ids: [...Object.values(incident), ...Object.values(alert)] } : undefined;
}

/** Both the observed and plain-map resolvers use this all-or-nothing lookup. */
export function monitoringLookup(
  severities: readonly NamedSeverity[], lookup: (key: string) => string | undefined, alertSeverities: readonly NamedSeverity[] = [],
): OneUptimeRefs["monitoringIds"] {
  const catalog = severityIds(severities, alertSeverities);
  return (setId) => {
    if (!catalog) return undefined;
    const keys = policyKeys(setId);
    const critical = lookup(keys.critical);
    const major = lookup(keys.major);
    const minor = lookup(keys.minor);
    if (!critical || !major || !minor || !distinctRoutingIds([...catalog.ids, critical, major, minor])) return undefined;
    return {
      critical: { severityId: catalog.incident.critical, alertSeverityId: catalog.alert.critical, policyId: critical },
      major: { severityId: catalog.incident.major, alertSeverityId: catalog.alert.major, policyId: major },
      minor: { severityId: catalog.incident.minor, alertSeverityId: catalog.alert.minor, policyId: minor },
    };
  };
}

/** Nothing resolved: every policy is still to be created and no owner is a user yet. */
export const NO_REFS: OneUptimeRefs = {
  policyIdForSet: () => undefined,
  userIdForEmail: () => undefined,
  monitoringIds: () => undefined,
};

/** Refs from plain maps (managed key → policy id, email → user id) and optional observed severities. */
export function refsFrom(
  policies: Readonly<Record<string, string>>, users: Readonly<Record<string, string>>,
  severities: readonly NamedSeverity[] = [], alertSeverities: readonly NamedSeverity[] = [],
): OneUptimeRefs {
  const policyIdForSet = (setId: string) => Object.hasOwn(policies, setId) ? policies[setId] : undefined;
  return {
    policyIdForSet,
    monitoringIds: monitoringLookup(severities, policyIdForSet, alertSeverities),
    userIdForEmail: (email) => {
      const e = email.toLowerCase();
      return Object.hasOwn(users, e) ? users[e] : undefined;
    },
  };
}
