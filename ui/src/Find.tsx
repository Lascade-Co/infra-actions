// The search in the top bar: every droplet and Worker, by name, description or hostname. "/" focuses it.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { fileHosts } from "../../src/workers/names.js";
import { builtConfig, data } from "./data";
import { Icon } from "./live/ui";
import { toHash } from "./route";

export interface Found {
  name: string;
  view: "droplet" | "worker";
  note: string;
  /** Lowercase: the name first, then everything else it can be found by. */
  text: string;
}

export function index(): Found[] {
  const config = builtConfig();
  const files = new Map((config?.droplets ?? []).map((d) => [d.file.name, d.file]));
  const names = new Set([...files.keys(), ...(data.snapshot?.droplets ?? []).map((d) => d.name)]);
  const droplets = [...names].map((name): Found => {
    const f = files.get(name);
    return { name, view: "droplet", note: f ? (f.env ?? "no env") : "no file", text: [name, f?.description, ...(f?.web?.hostnames ?? [])].join(" ").toLowerCase() };
  });
  const workers = (config?.workers ?? []).map(({ file: f }): Found => ({ name: f.name, view: "worker", note: "Worker", text: [f.name, f.description, ...fileHosts(f, config!.account.cloudflare.zones).map((h) => h.hostname)].join(" ").toLowerCase() }));
  return [...droplets, ...workers];
}

export function search(all: readonly Found[], query: string): Found[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const rank = (f: Found) => (f.name.startsWith(q) ? 0 : f.name.includes(q) ? 1 : 2);
  return all.filter((f) => f.text.includes(q)).sort((a, b) => rank(a) - rank(b) || a.name.length - b.name.length || (a.name < b.name ? -1 : 1)).slice(0, 12);
}

export function Find() {
  const all = useMemo(index, []);
  const input = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const [open, setOpen] = useState(false);
  const hits = search(all, q);
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (ev.key !== "/" || ev.metaKey || ev.ctrlKey || ev.altKey || (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable))) return;
      ev.preventDefault();
      input.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const go = (f: Found | undefined) => {
    if (!f) return;
    setQ("");
    setOpen(false);
    input.current?.blur();
    location.hash = toHash({ view: f.view, name: f.name });
  };
  const listed = open && q.trim() !== "";
  return (
    <div class="find">
      <Icon name="search" />
      <input
        ref={input}
        type="search"
        role="combobox"
        aria-autocomplete="list"
        list={undefined}
        aria-label="Find a droplet, Worker or hostname"
        aria-expanded={listed}
        aria-controls="found"
        aria-activedescendant={listed && hits[at] ? `found-${at}` : undefined}
        placeholder="Find a droplet, Worker or hostname"
        autocomplete="off"
        spellcheck={false}
        value={q}
        onInput={(ev) => {
          setQ(ev.currentTarget.value);
          setAt(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(ev) => {
          if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
            ev.preventDefault();
            if (hits.length) setAt((at + (ev.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length);
          } else if (ev.key === "Enter") go(hits[at]);
          else if (ev.key === "Escape") {
            setQ("");
            input.current?.blur();
          }
        }}
      />
      {listed ? (
        <ul class="found" id="found" role="listbox" aria-label="Results">
          {hits.map((f, i) => (
            // Pressed, not clicked: a click comes after the box has lost focus and closed the list.
            <li key={`${f.view}/${f.name}`} id={`found-${i}`} role="option" aria-selected={i === at} onMouseDown={(ev) => { ev.preventDefault(); go(f); }}>
              {f.name} <small>{f.note}</small>
            </li>
          ))}
          {hits.length ? null : <li class="none">Nothing matches.</li>}
        </ul>
      ) : null}
    </div>
  );
}
