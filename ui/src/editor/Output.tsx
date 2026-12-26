// The editor's output side: status, Create pull request, the diff against main, the YAML to copy, what happens next, and the draft notice. EditorPanes is the phone tab switch for Form and Output.
import { diffLines, type Change } from "diff";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { InfraConfig } from "../../../src/core/model.js";
import type { EditCheck } from "../model/validate";
import { utc } from "../names";
import { browserStorage, clearDraft, draftAction, saveDraft, type Draft } from "./drafts";
import type { Hint } from "./hints";
import { editFileUrl, historyUrl, newFileUrl } from "./links";
import { CreatePullRequest } from "./PullRequest";
import { FileProblems } from "./Retire";

export interface OutputProps {
  path: string;
  /** The edited file's text. */
  text: string;
  /** The file on main as built; null for a new file. */
  original: string | null;
  check: EditCheck;
  config: InfraConfig | undefined;
  hints: Hint[];
  commit: { sha: string; date: string } | null;
  /** A stored draft for this path is still waiting to be restored or discarded: don't save over it. */
  holdDraft: boolean;
}

function DiffView({ parts, label }: { parts: Change[]; label: string }) {
  return (
    <pre class="out-diff mono" aria-label={label}>
      {parts.map((p, i) => (
        <span key={i} class={p.added ? "add" : p.removed ? "del" : "same"}>
          {p.value.replace(/\n$/, "").split("\n").map((l) => `${p.added ? "+" : p.removed ? "-" : " "} ${l}\n`).join("")}
        </span>
      ))}
    </pre>
  );
}

export const PASS_COPY = "File checks pass. The PR plan adds live checks.";
export const WAITING_COPY = "File checks couldn't run: these files don't load.";

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export function Output({ path, text, original, check, config, hints, commit, holdDraft }: OutputProps) {
  const repo = config?.account.github.infra_repo;
  const isNew = original === null;
  const errors = check.forFile.filter((d) => d.level === "error").length + check.elsewhere.length;
  const warnings = check.forFile.filter((d) => d.level === "warning").length;
  const counts = `${plural(errors, "error")}, ${plural(warnings, "warning")}`;
  // Other files' load errors (main's own included) stop every check; this file's are in its counts.
  const blockers = check.blocking.filter((d) => d.file !== path);

  const [copied, setCopied] = useState<"done" | "manual" | null>(null);
  const yamlRef = useRef<HTMLPreElement>(null);

  // Drafts: saved once the text has moved off what the page opened with; removed when it moves back.
  // Held while an older stored draft is unresolved; edits made meanwhile are saved once it is.
  const opened = useRef(text);
  const touched = useRef(false);
  useEffect(() => {
    const action = draftAction({ text, opened: opened.current, touched: touched.current, held: holdDraft });
    if (action === "skip") return;
    touched.current = true;
    if (action === "clear") clearDraft(browserStorage(), path);
    else saveDraft(browserStorage(), path, { text, baseSha: commit?.sha ?? null, savedAt: new Date().toISOString() });
  }, [text, path, commit?.sha, holdDraft]);

  const parts = useMemo(() => diffLines(original ?? "", text), [original, text]);
  const changed = parts.some((p) => p.added || p.removed);

  const select = () => {
    const el = yamlRef.current;
    const sel = globalThis.getSelection?.();
    if (!el || !sel) return;
    const r = document.createRange();
    r.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(r);
  };
  const copy = () => {
    // Called inside the click handler, so the browser counts it as a user gesture.
    let p: Promise<void> | undefined;
    try {
      p = navigator.clipboard?.writeText(text);
    } catch {
      p = undefined;
    }
    if (!p) {
      select();
      setCopied("manual");
      return;
    }
    p.then(
      () => setCopied("done"),
      () => {
        select();
        setCopied("manual");
      },
    );
  };

  const open = repo ? (isNew ? newFileUrl(repo, path, text) : { url: editFileUrl(repo, path), prefilled: false }) : undefined;

  return (
    <div class="out">
      <div class={`out-status ${check.status === "file-checks-pass" ? "ok" : "bad"}`} role="status">
        {check.status === "errors" ? (
          <>
            <b>Fix {plural(errors, "error")} before opening a PR.</b>
            <span class="out-counts"> {counts}</span>
          </>
        ) : check.status === "checks-waiting" ? (
          <b>{WAITING_COPY}</b>
        ) : (
          <>
            <b>{PASS_COPY}</b>
            <span class="out-counts"> {counts}</span>
          </>
        )}
      </div>
      {blockers.length > 0 ? (
        <>
          {check.status === "checks-waiting" ? null : <p class="out-note">{WAITING_COPY}</p>}
          <FileProblems list={blockers} />
        </>
      ) : null}
      {check.hints.map((h) => <p key={h} class="out-note">{h}</p>)}
      {hints.map((h) => (
        <p key={h.text} class="out-note">
          {h.text} {h.href ? <a href={h.href}>Open</a> : null}
        </p>
      ))}

      <CreatePullRequest
        ask={{ path, original, text }}
        blocked={check.status !== "file-checks-pass" ? "Fix the problems above first." : changed ? null : "Nothing has changed yet."}
        onMade={() => clearDraft(browserStorage(), path)}
      />

      <h3>Diff against main</h3>
      {changed ? (
        <DiffView parts={parts} label="Line diff" />
      ) : (
        <p class="out-note">No changes from main.</p>
      )}

      <h3>{isNew ? "New file" : "Edited file"}</h3>
      <pre class="out-yaml mono" ref={yamlRef} tabIndex={0}>{text}</pre>
      <div class="out-actions">
        <button type="button" class="out-btn" onClick={copy}>Copy</button>
        {open ? <a class="out-btn" href={open.url} target="_blank" rel="noopener noreferrer">Open on GitHub</a> : <span class="out-note">The infra repo is not known, so there is no GitHub link.</span>}
        <span class="out-note" role="status">
          {copied === "done" ? "Copied." : copied === "manual" ? "Couldn't copy. The text is selected: copy it yourself." : ""}
        </span>
      </div>
      {open && isNew && !open.prefilled ? <p class="out-note">This file is too long for the link to carry. Copy it, then paste it into the GitHub editor that opens.</p> : null}
      {open && !isNew ? <p class="out-note">GitHub opens the current file: paste the copied text over it.</p> : null}

      {!isNew && commit && repo ? (
        <p class="out-note">
          Built from main at <span class="mono">{commit.sha.slice(0, 7)}</span>, <time dateTime={commit.date}>{utc(commit.date)}</time>.{" "}
          <a href={historyUrl(repo, path)} target="_blank" rel="noopener noreferrer">History of this file</a>. If it changed since, reload this page first.
        </p>
      ) : null}

      <h3>What happens next</h3>
      <ol class="out-next">
        <li>The plan runs on the pull request and comments on it with the live changes.</li>
        <li>You send the link to an admin, who reads the plan and merges. Nothing changes before that.</li>
      </ol>
    </div>
  );
}

export interface DraftNoticeProps {
  path: string;
  /** The pending draft (pendingDraft), or null. */
  found: { draft: Draft; stale: boolean } | null;
  current: string;
  onApply(text: string): void;
  /** Restored or discarded: the caller drops `found` and draft saving resumes. */
  onResolved(): void;
}

/** A saved draft for this file, never applied until the person says so. */
export function DraftNotice({ path, found, current, onApply, onResolved }: DraftNoticeProps) {
  const [reviewing, setReviewing] = useState(false);
  if (!found) return null;
  const { draft, stale } = found;
  const discard = () => {
    clearDraft(browserStorage(), path);
    onResolved();
  };
  const apply = (d: Draft) => {
    onApply(d.text);
    onResolved();
  };
  return (
    <div class="callout out-draft" role="region" aria-label="Saved draft">
      <b>{stale ? "Draft from an older version" : "Unsent draft"}</b> saved <time dateTime={draft.savedAt}>{utc(draft.savedAt)}</time>.{" "}
      {stale ? "The file has changed since, so it is not applied for you." : "It is not applied until you say so."}
      <div class="out-actions">
        <button type="button" class="out-btn" onClick={discard}>Discard</button>
        {reviewing ? null : <button type="button" class="out-btn" onClick={() => setReviewing(true)}>Review against the current file</button>}
        {!stale ? <button type="button" class="out-btn primary" onClick={() => apply(draft)}>Restore draft</button> : null}
      </div>
      {reviewing ? (
        <>
          <DiffView parts={diffLines(current, draft.text)} label="Draft against the current file" />
          <div class="out-actions">
            <button type="button" class="out-btn primary" onClick={() => apply(draft)}>Use this draft</button>
          </div>
        </>
      ) : null}
    </div>
  );
}

/** Form and Output side by side on wide screens, tabs on phones. */
export function EditorPanes({ form, output, errors }: { form: ComponentChildren; output: ComponentChildren; errors?: number }) {
  const [tab, setTab] = useState<"form" | "output">("form");
  return (
    <div class={`panes show-${tab}`}>
      <div class="pane-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "form"} onClick={() => setTab("form")}>Form</button>
        <button type="button" role="tab" aria-selected={tab === "output"} onClick={() => setTab("output")}>
          Output{errors ? ` (${errors})` : ""}
        </button>
      </div>
      <div class="pane pane-form">{form}</div>
      <div class="pane pane-out">{output}</div>
    </div>
  );
}
