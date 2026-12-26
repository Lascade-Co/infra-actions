// Create pull request: the change goes to this site's backend, which opens the pull request; then a popup with the
// link to send to an admin.
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon, OutLink } from "../live/ui";
import type { PullRequestAsk, PullRequestMade, Status } from "../live/types";
import { useLive } from "../live/use";

export type Sent = { made: PullRequestMade } | { problem: string };

/** Asks the backend for a pull request. Never throws: what went wrong comes back in words. */
export async function send(ask: PullRequestAsk): Promise<Sent> {
  try {
    const res = await fetch("/api/pull-request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ask) });
    if (!res.headers.get("content-type")?.includes("json")) return { problem: res.redirected ? "Your sign-in has expired. Copy your change, then reload the page." : "This site can't create pull requests here." };
    const body = (await res.json()) as PullRequestMade & { error?: string };
    return res.ok ? { made: body } : { problem: body.error ?? "The pull request could not be created." };
  } catch {
    return { problem: "This site can't be reached, so it is not known whether the pull request was created. Check GitHub before you try again." };
  }
}

export function CreatePullRequest({ ask, blocked, danger, onMade }: {
  ask: Omit<PullRequestAsk, "reason">;
  /** Why it can't be created yet, or null. */
  blocked: string | null;
  danger?: boolean;
  onMade?(): void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Kept with the text it was made from: the same change is not sent twice, an edited one can be.
  const [last, setLast] = useState<{ made: PullRequestMade; text: string | null } | null>(null);
  const [popup, setPopup] = useState(false);
  const status = useLive<Status>("/api/status");
  const off = status.state === "off" || (status.state === "ready" && !status.data.github);
  const done = last !== null && last.text === ask.text;

  const create = async () => {
    setBusy(true);
    setProblem(null);
    const sent = await send({ ...ask, reason: reason.trim() });
    setBusy(false);
    if ("problem" in sent) return setProblem(sent.problem);
    setLast({ made: sent.made, text: ask.text });
    setPopup(true);
    onMade?.();
  };

  return (
    <div class="pr">
      <label for="pr-reason">Why this change? <small>Optional, for the admin who reviews it.</small></label>
      <textarea id="pr-reason" class="f-in" rows={2} maxLength={1000} value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
      <div class="out-actions">
        <button type="button" class={`btn primary${danger ? " danger" : ""}`} disabled={off || busy || done || blocked !== null} onClick={() => void create()}>
          <Icon name="pull" />
          {busy ? "Creating…" : danger ? "Create pull request to remove it" : "Create pull request"}
        </button>
        {done ? (
          <button type="button" class="btn" onClick={() => setPopup(true)}>
            Show link to #{last.made.number}
          </button>
        ) : null}
        <span class="out-note" role="status">{off ? "Creating pull requests is not set up on this site yet. Use GitHub instead." : done ? "Created." : blocked}</span>
      </div>
      {problem ? <p class="f-diag error" role="alert">{problem}</p> : null}
      {last && popup ? <MadePopup made={last.made} onClose={() => setPopup(false)} /> : null}
    </div>
  );
}

function MadePopup({ made, onClose }: { made: PullRequestMade; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const link = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<"done" | "manual" | null>(null);
  useEffect(() => dialog.current?.showModal(), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(made.url);
      setCopied("done");
    } catch {
      link.current?.select();
      setCopied("manual");
    }
  };
  return (
    <dialog ref={dialog} class="popup" aria-labelledby="made-title" onClose={onClose} onClick={(e) => e.target === dialog.current && dialog.current?.close()}>
      <div class="popup-body">
        <div class="card-head">
          <h2 id="made-title">Pull request #{made.number} created</h2>
          <button type="button" class="btn icon-only" aria-label="Close" onClick={() => dialog.current?.close()}>
            <Icon name="close" />
          </button>
        </div>
        <p>Send this link to an admin. Nothing changes until they merge it.</p>
        <div class="popup-link">
          <input ref={link} class="f-in mono" readOnly value={made.url} aria-label="Pull request link" onFocus={(e) => e.currentTarget.select()} />
          <button type="button" class="btn primary" autofocus onClick={() => void copy()}>
            {copied === "done" ? "Copied" : "Copy link"}
          </button>
        </div>
        <p class="quiet" role="status">{copied === "manual" ? "Couldn't copy. The link is selected: copy it yourself." : ""}</p>
        <OutLink button href={made.url}>Open on GitHub</OutLink>
      </div>
    </dialog>
  );
}
