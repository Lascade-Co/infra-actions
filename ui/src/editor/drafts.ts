// Drafts in localStorage, one per file path, with the data commit they were based on. Every
// storage access is wrapped: a blocked or full storage just means no drafts.

export interface Draft {
  text: string;
  baseSha: string | null;
  savedAt: string;
}

const key = (path: string) => `infra-ui:draft:${path}`;

/** The browser's localStorage, or undefined when it is blocked. */
export function browserStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function saveDraft(storage: Storage | undefined, path: string, d: Draft): void {
  try {
    storage?.setItem(key(path), JSON.stringify(d));
  } catch {
    // no drafts without storage
  }
}

/** stale: the draft was started from another commit than the one the page was built from. */
export function loadDraft(storage: Storage | undefined, path: string, currentSha: string | null): { draft: Draft; stale: boolean } | null {
  try {
    const raw = storage?.getItem(key(path));
    if (!raw) return null;
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) return null;
    const { text, baseSha, savedAt } = v as Record<string, unknown>;
    if (typeof text !== "string" || typeof savedAt !== "string" || !(baseSha === null || typeof baseSha === "string")) return null;
    return { draft: { text, baseSha, savedAt }, stale: baseSha !== currentSha };
  } catch {
    return null;
  }
}

export function clearDraft(storage: Storage | undefined, path: string): void {
  try {
    storage?.removeItem(key(path));
  } catch {
    // nothing to clear
  }
}
