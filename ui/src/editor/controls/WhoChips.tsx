// Chips for a list of short values, with a suggestion box: who-lists (ssh, owners, web.access
// values, allow.tunnel[].who) and plain lists (hostnames, zones, emails).
import { useId, useState } from "preact/hooks";
import type { AccountConfig } from "../../../../src/core/model.js";
import { suggestWho, type Suggestion, type WhoContext } from "../suggest";

export interface ComboProps {
  label: string;
  text: string;
  suggestions: Suggestion[];
  placeholder?: string;
  mono?: boolean;
  onText(text: string): void;
  onPick(s: Suggestion): void;
  /** Enter with no suggestion highlighted. */
  onEnter?(text: string): void;
}

/** A text input with a suggestion list (ARIA combobox). */
export function Combo({ label, text, suggestions, placeholder, mono = true, onText, onPick, onEnter }: ComboProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const shown = open && suggestions.length > 0;
  // The list closes once something is added; typing opens it again.
  // A prefix such as "droplet:" goes into the box to be completed, so the list stays open for it.
  const pick = (s: Suggestion) => {
    setActive(-1);
    setOpen(s.value.endsWith(":"));
    onPick(s);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      const n = suggestions.length;
      if (n) setActive((a) => (e.key === "ArrowDown" ? (a + 1) % n : (a <= 0 ? n : a) - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const s = shown && active >= 0 ? suggestions[active] : undefined;
      if (s) pick(s);
      else if (onEnter) {
        setOpen(false);
        onEnter(text);
      }
    } else if (e.key === "Escape" && shown) {
      e.preventDefault();
      setOpen(false);
    }
  };
  return (
    <div class="f-combo">
      <input
        class={`f-in${mono ? " mono" : ""}`}
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={`${id}-list`}
        aria-activedescendant={shown && active >= 0 ? `${id}-${active}` : undefined}
        autoComplete="off"
        autoCapitalize="off"
        spellcheck={false}
        placeholder={placeholder}
        value={text}
        onInput={(e) => {
          setActive(-1);
          setOpen(true);
          onText((e.target as HTMLInputElement).value);
        }}
        onFocus={() => setOpen(true)}
        // After a pick the input keeps focus with the list closed; a tap opens it again.
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      {shown && (
        <ul class="f-list" role="listbox" id={`${id}-list`}>
          {suggestions.map((s, i) => (
            <li
              key={s.value}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === active}
              // mousedown, not click: keep the input's focus.
              onMouseDown={(e) => {
                e.preventDefault();
                pick(s);
              }}
            >
              <span class="mono">{s.label}</span>
              {s.detail && <small>{s.detail}</small>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The current entries, each with ×. */
export function ChipList({ list, onChange }: { list: string[]; onChange(list: string[]): void }) {
  if (!list.length) return null;
  return (
    <ul class="f-chiplist">
      {list.map((v, i) => (
        <li key={`${i}:${v}`} class="f-chip">
          <span class="mono">{v}</span>
          <button type="button" aria-label={`Remove ${v}`} title={`Remove ${v}`} onClick={() => onChange(list.filter((_, j) => j !== i))}>
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}

export interface ChipsProps {
  label: string;
  value: readonly unknown[];
  onChange(list: string[]): void;
  suggest?(typed: string): Suggestion[];
  placeholder?: string;
}

export function Chips({ label, value, onChange, suggest, placeholder }: ChipsProps) {
  const [typed, setTyped] = useState("");
  const [note, setNote] = useState("");
  const list = value.map(String);
  const add = (v: string) => {
    const t = v.trim();
    if (!t) return;
    // A prefix such as "ip:" goes into the box to be completed.
    if (t.endsWith(":")) {
      setTyped(t);
      return;
    }
    setTyped("");
    if (list.includes(t)) {
      setNote(`${t} is already listed`);
      return;
    }
    setNote("");
    onChange([...list, t]);
  };
  // A prefix already in the box (ip:) is not offered again.
  const suggestions = (suggest?.(typed) ?? []).filter((s) => !list.includes(s.value) && s.value !== typed.trim());
  return (
    <div class="f-chips">
      <ChipList list={list} onChange={onChange} />
      <div class="f-line">
        <Combo
          label={`Add to ${label}`}
          text={typed}
          suggestions={suggestions}
          placeholder={placeholder ?? "Add…"}
          onText={(t) => {
            setNote("");
            if (t.endsWith(",")) add(t.slice(0, -1));
            else setTyped(t);
          }}
          onPick={(s) => add(s.value)}
          onEnter={add}
        />
        <button type="button" class="f-plus" aria-label={`Add to ${label}`} title="Add" disabled={!typed.trim()} onClick={() => add(typed)}>
          +
        </button>
      </div>
      {note && <p class="f-note">{note}</p>}
    </div>
  );
}

const PLACEHOLDER: Record<WhoContext, string> = {
  ssh: "Group, email, staff…",
  owners: "Group or email…",
  web: "Add who…",
  tunnel: "staff or service-token:…",
};

export interface WhoChipsProps {
  label: string;
  context: WhoContext;
  value: readonly unknown[];
  account: AccountConfig | undefined;
  /** Droplet file names, for droplet callers (web.access only). */
  droplets?: readonly string[];
  /** The droplet being edited: offered last as a droplet caller. */
  self?: string;
  onChange(list: string[]): void;
}

export function WhoChips({ label, context, value, account, droplets, self, onChange }: WhoChipsProps) {
  return (
    <Chips
      label={label}
      value={value}
      onChange={onChange}
      suggest={(typed) => (account ? suggestWho(context, account, typed, droplets, self) : [])}
      placeholder={PLACEHOLDER[context]}
    />
  );
}
