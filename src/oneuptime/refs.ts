// How the monitors find the OneUptime ids of things other parts of this module own: each owner
// set's on-call policy (decision 27) and each owner's user (decision 23). The monitors never look
// these up themselves; the engine hands in a resolver, at plan time from what was observed, and at
// apply time refreshed after the policies (and members) were applied.

export interface OneUptimeRefs {
  /** The on-call policy of an owner set (DesiredDroplet.ownerSetId); undefined = policy not created yet. */
  policyIdForSet(ownerSetId: string): string | undefined;
  /** The project user of an owner (lowercase email); undefined = not a project member yet. */
  userIdForEmail(email: string): string | undefined;
}

/** Nothing resolved: every policy is still to be created and no owner is a user yet. */
export const NO_REFS: OneUptimeRefs = {
  policyIdForSet: () => undefined,
  userIdForEmail: () => undefined,
};

/** Refs from plain maps (owner set id → policy id, email → user id). */
export function refsFrom(policies: Readonly<Record<string, string>>, users: Readonly<Record<string, string>>): OneUptimeRefs {
  return {
    policyIdForSet: (setId) => (Object.hasOwn(policies, setId) ? policies[setId] : undefined),
    userIdForEmail: (email) => {
      const e = email.toLowerCase();
      return Object.hasOwn(users, e) ? users[e] : undefined;
    },
  };
}
