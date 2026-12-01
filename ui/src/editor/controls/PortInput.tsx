// Ports as "443/tcp": a number field (a range such as 8000-8010 is allowed) plus a tcp/udp toggle.
// The text is written as typed; the checks report a bad port.
import { useState } from "preact/hooks";
import { joinPort, splitPort, type Protocol } from "../fields";
import { ChipList } from "./WhoChips";

export interface PortInputProps {
  label: string;
  value: string;
  onChange(value: string): void;
}

export function PortInput({ label, value, onChange }: PortInputProps) {
  const parsed = splitPort(value);
  // The toggle's choice is kept while there is no number yet (nothing is written until there is).
  const [chosen, setChosen] = useState<Protocol>(parsed.protocol);
  const protocol = /\/(tcp|udp)$/.test(value) ? parsed.protocol : chosen;
  return (
    <PortFields
      label={label}
      number={parsed.number}
      protocol={protocol}
      onChange={(n, p) => {
        setChosen(p);
        if (n.trim() || value) onChange(n.trim() ? joinPort(n, p) : "");
      }}
    />
  );
}

function PortFields(p: { label: string; number: string; protocol: Protocol; onChange(number: string, protocol: Protocol): void; onEnter?(): void }) {
  return (
    <div class="f-port">
      <input
        class="f-in mono"
        aria-label={`${p.label} number`}
        inputMode="numeric"
        autoComplete="off"
        placeholder="443"
        value={p.number}
        onInput={(e) => p.onChange((e.target as HTMLInputElement).value, p.protocol)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && p.onEnter) {
            e.preventDefault();
            p.onEnter();
          }
        }}
      />
      <span class="f-seg" role="group" aria-label={`${p.label} protocol`}>
        {(["tcp", "udp"] as const).map((proto) => (
          <button key={proto} type="button" aria-pressed={p.protocol === proto} onClick={() => p.onChange(p.number, proto)}>
            {proto}
          </button>
        ))}
      </span>
    </div>
  );
}

export interface PortListProps {
  label: string;
  value: readonly unknown[];
  onChange(list: string[]): void;
}

/** A list of ports (allow.*.ports): chips, plus a port field and + to add one. */
export function PortList({ label, value, onChange }: PortListProps) {
  const [number, setNumber] = useState("");
  const [protocol, setProtocol] = useState<Protocol>("tcp");
  const [note, setNote] = useState("");
  const list = value.map(String);
  const add = () => {
    if (!number.trim()) return;
    const port = joinPort(number, protocol);
    setNumber("");
    if (list.includes(port)) {
      setNote(`${port} is already listed`);
      return;
    }
    setNote("");
    onChange([...list, port]);
  };
  return (
    <div class="f-chips">
      <ChipList list={list} onChange={onChange} />
      <div class="f-line">
        <PortFields
          label={`New ${label}`}
          number={number}
          protocol={protocol}
          onChange={(n, p) => {
            setNote("");
            setNumber(n);
            setProtocol(p);
          }}
          onEnter={add}
        />
        <button type="button" class="f-plus" aria-label={`Add to ${label}`} title="Add" disabled={!number.trim()} onClick={add}>
          +
        </button>
      </div>
      {note && <p class="f-note">{note}</p>}
    </div>
  );
}
