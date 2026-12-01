// A dropdown of known values (an enum, the profiles). A current value that isn't one of them stays
// selectable, so the select never shows, or writes, something the file doesn't say.
import { Info } from "../Info";

export interface EnumSelectProps {
  label: string;
  value: unknown;
  options: readonly string[];
  /** What each value means (schema x-enum-descriptions), for the value's ⓘ. */
  meanings?: Record<string, string>;
  onChange(value: string): void;
}

export function EnumSelect({ label, value, options, meanings, onChange }: EnumSelectProps) {
  const current = value === undefined || value === null ? "" : String(value);
  const all = current && !options.includes(current) ? [...options, current] : options;
  return (
    <div class="f-line">
      <select class="f-in f-select" aria-label={label} value={current} onChange={(e) => onChange((e.target as HTMLSelectElement).value)}>
        {current === "" && <option value="">Choose…</option>}
        {all.map((o) => (
          <option key={o} value={o}>
            {o}
            {options.includes(o) ? "" : " (unknown)"}
          </option>
        ))}
      </select>
      <Info text={meanings?.[current]} label={current} />
    </div>
  );
}
