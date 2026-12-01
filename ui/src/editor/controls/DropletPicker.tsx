// allow.droplet[].from: a droplet file name, searchable. Free text is kept (the checks report an
// unknown droplet).
import type { InfraConfig } from "../../../../src/core/model.js";
import { suggestDroplets } from "../suggest";
import { Combo } from "./WhoChips";

export interface DropletPickerProps {
  label: string;
  value: unknown;
  config: InfraConfig | undefined;
  /** The droplet being edited, never offered. */
  self: string;
  onChange(name: string): void;
}

export function DropletPicker({ label, value, config, self, onChange }: DropletPickerProps) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  const names = config ? suggestDroplets(config, text, self).filter((n) => n !== text) : [];
  return (
    <Combo
      label={label}
      text={text}
      suggestions={names.map((n) => ({ value: n, label: n }))}
      placeholder="Search droplets…"
      onText={onChange}
      onPick={(s) => onChange(s.value)}
    />
  );
}
