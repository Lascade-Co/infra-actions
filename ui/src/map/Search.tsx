// The map's search box: matches names, descriptions, site hostnames and tunnel connectors ("tunnel", "tunnel nyc1"); arrow keys and Enter pick,
// Esc clears. MapView focuses it on "/".

import type { RefObject } from "preact";
import { useMemo, useState } from "preact/hooks";
import type { MapNode } from "../model/graph";

export function Search({ nodes, inputRef, onPick }: { nodes: MapNode[]; inputRef: RefObject<HTMLInputElement | null>; onPick(name: string): void }) {
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const [open, setOpen] = useState(false);
  const s = q.trim().toLowerCase();
  const hits = useMemo(() => {
    if (!s) return [];
    const match = (n: MapNode): boolean =>
      n.name.toLowerCase().includes(s) || (n.file?.description ?? "").toLowerCase().includes(s) || (n.file?.web?.hostnames ?? []).some((h) => h.toLowerCase().includes(s)) || (!!n.file?.tunnel && `tunnel ${n.file.tunnel}`.includes(s));
    const rank = (n: MapNode): number => (n.name.startsWith(s) ? 0 : 1);
    return nodes
      .filter(match)
      .sort((a, b) => rank(a) - rank(b) || a.name.length - b.name.length)
      .slice(0, 12);
  }, [s, nodes]);
  const reset = (): void => {
    setQ("");
    setOpen(false);
    inputRef.current?.blur();
  };
  const pick = (i: number): void => {
    const n = hits[i];
    if (!n) return;
    reset();
    onPick(n.name);
  };
  const note = (n: MapNode): string => (n.file ? `${n.file.env}${n.file.swarm ? " · swarm" : ""}${n.file.tunnel ? ` · tunnel ${n.file.tunnel}` : ""}` : "no file");
  return (
    <div class="search">
      <svg viewBox="0 0 16 16" stroke-width="1.8" aria-hidden="true">
        <circle cx="7" cy="7" r="5" />
        <path d="M11 11l3.5 3.5" />
      </svg>
      <input
        ref={inputRef}
        type="search"
        placeholder="Search droplets  ( / )"
        autocomplete="off"
        spellcheck={false}
        aria-label="Search droplets"
        value={q}
        onInput={(ev) => {
          setQ(ev.currentTarget.value);
          setHi(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(ev) => {
          if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
            ev.preventDefault();
            if (hits.length) setHi((hi + (ev.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length);
          } else if (ev.key === "Enter") pick(hi);
          else if (ev.key === "Escape") reset();
        }}
      />
      {open && s && (
        <div class="results" role="listbox">
          {hits.length ? (
            hits.map((n, i) => (
              <button
                key={n.name}
                role="option"
                aria-selected={i === hi}
                onPointerDown={(ev) => {
                  ev.preventDefault();
                  pick(i);
                }}
              >
                {n.name}
                <span>{note(n)}</span>
              </button>
            ))
          ) : (
            <div class="none">No droplet matches.</div>
          )}
        </div>
      )}
    </div>
  );
}
