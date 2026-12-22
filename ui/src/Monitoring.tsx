import { Fragment } from "preact";
import { INSTALLER_TOKEN } from "../../src/monitoring/resolve.js";
import type { ReleaseManifest } from "../../src/monitoring/types.js";
import type { MonitoringView } from "./model/monitoring";
import { toHash } from "./route";

export function ReleaseDigests({ release }: { release: ReleaseManifest }) {
  return (
    <details class="monitoring">
      <summary>Agent {release.version} · SHA-256</summary>
      <dl class="kv">
        {Object.entries(release.sha256).map(([arch, digest]) => (
          <Fragment key={arch}>
            <dt>{arch}</dt>
            <dd class="mono">{digest}</dd>
          </Fragment>
        ))}
      </dl>
    </details>
  );
}

/** Effective settings are separate from the form controls: never write them back to YAML. */
export function MonitoringDetails({ view }: { view: MonitoringView }) {
  const { effective, profile, frozen, tracePending, release, rows, notes } = view;
  return (
    <div class="monitoring">
      <dl class="kv">
        <dt>monitoring</dt>
        <dd>{profile ? <a class="go" href={toHash({ view: "edit", section: "monitoring", name: profile, isNew: false })}>{profile}</a> : "Defined on this droplet"}</dd>
        {effective && (
          <>
            <dt>service</dt><dd class="mono">{effective.service}</dd>
            <dt>owners</dt><dd>{view.owners.join(", ")}</dd>
            <dt>mode</dt><dd>{effective.mode === "shadow" ? "shadow (no notifications)" : "live"}</dd>
            <dt>agent</dt><dd>{effective.needsAgent ? `${effective.version} · needs ${INSTALLER_TOKEN} SSH access` : "Not needed"}</dd>
            {!!effective.workloads.length && <><dt>workloads</dt><dd class="mono">{effective.workloads.join(", ")}</dd></>}
          </>
        )}
      </dl>
      {!effective && <p class="f-diag error">Cannot resolve monitoring for this droplet.</p>}
      {frozen && <p class="f-note">Frozen: changes won’t be applied to this node.</p>}
      {tracePending && <p class="f-note">App tracing pending: the app owner must enable tracing and redeploy separately. These files can’t confirm that traces are arriving.</p>}
      {notes.map((note) => <p key={note} class="f-note">{note}</p>)}
      {effective && (
        <details>
          <summary>Effective settings</summary>
          <p class="f-note">From the files, not live status. Only explicit values and overrides are stored on the droplet.</p>
          <dl class="kv monitoring-settings">
            {rows.map(({ path, value, source }) => (
              <Fragment key={path}>
                <dt>{path}</dt>
                <dd><span class="mono">{String(value)}</span> <span class="f-note">{source}</span></dd>
              </Fragment>
            ))}
          </dl>
        </details>
      )}
      {release && <ReleaseDigests release={release} />}
    </div>
  );
}
