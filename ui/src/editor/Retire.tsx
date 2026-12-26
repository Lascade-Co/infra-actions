// Retiring a droplet: the tool never deletes one, so this lists what has to happen, in order:
// the two steps, the other files to change first (one PR each), then the PR that removes the file. The other files come from the tool's own checks run without this file.
import { useMemo } from "preact/hooks";
import type { Diagnostic } from "../../../src/core/diagnostics.js";
import type { InfraFiles } from "../../../src/core/loader.js";
import { checkEdit } from "../model/validate";
import { fileRoute, toHash } from "../route";
import { deleteFileUrl } from "./links";
import { CreatePullRequest } from "./PullRequest";

/** Diagnostics grouped by file, each file linking to its editor. */
export function FileProblems({ list }: { list: Diagnostic[] }) {
  const byFile = new Map<string, Diagnostic[]>();
  for (const d of list) {
    const f = d.file ?? "";
    byFile.set(f, [...(byFile.get(f) ?? []), d]);
  }
  return (
    <ul class="probs">
      {[...byFile].map(([file, ds]) => {
        const r = file ? fileRoute(file) : undefined;
        return (
          <li key={file}>
            {r ? (
              <a class="go" href={toHash(r)}>
                {file}
              </a>
            ) : (
              <span class="mono">{file || "no file"}</span>
            )}
            <ul class="f-diags">
              {ds.map((d, i) => (
                <li key={i} class={`f-diag ${d.level}`}>
                  {d.path ? <span class="mono">{d.path}: </span> : null}
                  {d.message}
                </li>
              ))}
            </ul>
          </li>
        );
      })}
    </ul>
  );
}

export interface RetireProps {
  name: string;
  path: string;
  files: InfraFiles;
  repo: string | undefined;
  onBack(): void;
}

export function Retire({ name, path, files, repo, onBack }: RetireProps) {
  const removed = useMemo(() => {
    // Errors the files already have are not this removal's: compare against the files as they are.
    const baseline = checkEdit(files, path, files[path] ?? null);
    return checkEdit(files, path, null, baseline);
  }, [files, path]);
  // While the files don't load, the checks that find references don't run: what blocks them is listed instead.
  const blocked = removed.blocking.length > 0;

  return (
    <div class="retire">
      <div class="retire-head">
        <h2>
          Retire <span class="mono">{name}</span>
        </h2>
        <button type="button" class="out-btn" onClick={onBack}>
          Back to the form
        </button>
      </div>

      <section>
        <h3>Two steps</h3>
        <ol class="out-next">
          <li>An admin deletes the droplet by hand in DigitalOcean.</li>
          <li>Then the PR that removes its file can be merged. That merge cleans up the droplet's Cloudflare side and its ssh config entry.</li>
        </ol>
        <p class="out-note">The check fails if a removed file's droplet still exists, and also if other droplet files still refer to it.</p>
      </section>

      <section>
        <h3>Change these files first</h3>
        {blocked ? (
          <>
            <p class="out-note">
              The files don't load, so the checks that find what still refers to it can't run. Fix these first:
            </p>
            <FileProblems list={removed.blocking} />
          </>
        ) : removed.elsewhere.length > 0 ? (
          <>
            <p class="out-note">Without this file, these files fail the check. Change each one in its own PR and merge it before removing this file.</p>
            <FileProblems list={removed.elsewhere} />
          </>
        ) : (
          <p class="out-note">No other file refers to it.</p>
        )}
      </section>

      <section>
        <h3>Remove the file</h3>
        <p class="out-note">The pull request removes {path}. An admin merges it only after the steps above.</p>
        <CreatePullRequest
          ask={{ path, original: files[path] ?? null, text: null }}
          danger
          blocked={blocked ? "The files don't load, so what this breaks can't be checked." : removed.elsewhere.length ? "Change the files above first." : null}
        />
        {repo ? (
          <p class="out-note">
            Or <a href={deleteFileUrl(repo, path)} target="_blank" rel="noopener noreferrer">delete the file on GitHub</a> yourself.
          </p>
        ) : (
          <p class="out-note">The infra repo is not known, so there is no GitHub link.</p>
        )}
      </section>
    </div>
  );
}
