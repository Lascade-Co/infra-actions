// A section's files (Droplets or Profiles): search, then one link per file, plus New.
import { useMemo, useState } from "preact/hooks";
import type { InfraFiles } from "../../../src/core/loader.js";
import { toHash, type Section } from "../route";

const FILE_RE: Record<Section, RegExp> = {
  droplets: /^droplets\/([^/]+)\.yaml$/,
  // profiles/user-data/* are cloud-init files, not profiles.
  profiles: /^profiles\/([^/]+)\.yaml$/,
};

const TITLE: Record<Section, string> = { droplets: "Droplets", profiles: "Profiles" };

/** The names of a section's files, sorted. */
export function sectionNames(files: InfraFiles, section: Section): string[] {
  return Object.keys(files)
    .map((p) => FILE_RE[section].exec(p)?.[1])
    .filter((n): n is string => !!n)
    .sort();
}

export function FileList({ section, files }: { section: Section; files: InfraFiles }) {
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
      <input
        class="f-in mono files-search"
        type="search"
        placeholder={`Search ${names.length} ${section}`}
        aria-label={`Search ${section}`}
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
        <p class="out-note">{names.length ? "No file matches." : `No ${section} yet.`}</p>
      )}
    </div>
  );
}
