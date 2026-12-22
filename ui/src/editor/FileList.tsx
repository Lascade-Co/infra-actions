// A section's files: search, then one link per editable file, plus New.
import { useMemo, useState } from "preact/hooks";
import type { InfraFiles } from "../../../src/core/loader.js";
import type { InfraConfig } from "../../../src/core/model.js";
import { ReleaseDigests } from "../Monitoring";
import { fileRoute, toHash, type Section } from "../route";

const TITLE: Record<Section, string> = { droplets: "Droplets", profiles: "Profiles", monitoring: "Monitoring profiles" };

/** The names of a section's files, sorted. */
export function sectionNames(files: InfraFiles, section: Section): string[] {
  return Object.keys(files).flatMap((path) => {
    const route = fileRoute(path);
    return route?.view === "edit" && route.section === section && route.name ? [route.name] : [];
  }).sort();
}

export function FileList({ section, files, releases }: { section: Section; files: InfraFiles; releases?: InfraConfig["agentReleases"] }) {
  const [q, setQ] = useState("");
  const names = useMemo(() => sectionNames(files, section), [files, section]);
  const needle = q.trim().toLowerCase();
  const shown = needle ? names.filter((n) => n.toLowerCase().includes(needle)) : names;
  return (
    <div class="page files">
      <div class="files-head">
        <h1>{TITLE[section]}</h1>
        <a class="out-btn primary" href={toHash({ view: "edit", section, isNew: true })}>
          New
        </a>
      </div>
      {section === "monitoring" && <p class="out-note">These files set defaults for checks, diagnostics and incident recovery. They don’t create droplets.</p>}
      <input
        class="f-in mono files-search"
        type="search"
        placeholder={`Search ${names.length} ${TITLE[section].toLowerCase()}`}
        aria-label={`Search ${TITLE[section].toLowerCase()}`}
        value={q}
        onInput={(e) => setQ(e.currentTarget.value)}
      />
      {shown.length > 0 ? (
        <ul class="files-list">
          {shown.map((n) => (
            <li key={n}>
              <a class="mono" href={toHash({ view: "edit", section, name: n, isNew: false })}>
                {n}
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p class="out-note">{names.length ? "No file matches." : `No ${TITLE[section].toLowerCase()} yet.`}</p>
      )}
      {section === "monitoring" && (
        <section class="monitoring">
          <b>Agent releases (read-only)</b>
          {!releases ? <p class="out-note">Release data unavailable until the files load.</p>
            : !Object.keys(releases).length ? <p class="out-note">No release manifests yet.</p>
            : Object.values(releases).map((release) => <ReleaseDigests key={release.version} release={release} />)}
        </section>
      )}
    </div>
  );
}
