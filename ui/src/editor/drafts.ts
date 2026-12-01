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

/** A stored draft the person still has to restore or discard: one whose text isn't the file shown. */
export function pendingDraft(
  storage: Storage | undefined,
  path: string,
  currentSha: string | null,
  current: string,
): { draft: Draft; stale: boolean } | null {
  const found = loadDraft(storage, path, currentSha);
  return found && found.draft.text !== current ? found : null;
}

/**
 * What the editor does with its text: nothing until the text moves off what the page opened with
 * (touched), then save it, or clear the draft once it is back. Nothing at all while a stored draft
 * is unresolved (held), so it is never overwritten before the person restores or discards it.
 */
export function draftAction(s: { text: string; opened: string; touched: boolean; held: boolean }): "skip" | "save" | "clear" {
  if (s.held || (!s.touched && s.text === s.opened)) return "skip";
  return s.text === s.opened ? "clear" : "save";
}
