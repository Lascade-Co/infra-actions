// One key of the form: its label, ⓘ, remove control, the control itself and the diagnostics that
// belong to it (fields.ts diagnosticsAt).
import { createContext, type ComponentChildren } from "preact";
import { useContext } from "preact/hooks";
import type { Diagnostic } from "../../../src/core/diagnostics.js";
import type { InfraConfig } from "../../../src/core/model.js";
import type { SchemaKind } from "../../../src/core/schema.js";
import type { EditDoc } from "./doc";
import { diagnosticsAt } from "./fields";
import { Info } from "./Info";
import type { Path } from "./schemaWalk";

export interface FormCtx {
  kind: SchemaKind;
  doc: EditDoc;
  diagnostics: Diagnostic[];
  readOnlyName: boolean;
  /** The checkout as built (for suggestions); undefined if it doesn't load. */
  config: InfraConfig | undefined;
  /** The name of the file being edited (droplet pickers leave it out). */
  self: string;
  /** Call after every edit of `doc`. */
  change(): void;
}

export const FormContext = createContext<FormCtx | null>(null);

export function useForm(): FormCtx {
  const ctx = useContext(FormContext);
  if (!ctx) throw new Error("form control outside <Form>");
  return ctx;
}

export function Diagnostics({ list }: { list: Diagnostic[] }) {
  if (!list.length) return null;
  return (
    <ul class="f-diags">
      {list.map((d, i) => (
        <li key={i} class={`f-diag ${d.level}`}>
          {d.message}
        </li>
      ))}
    </ul>
  );
}

export interface RowProps {
  path: Path;
  label: string;
  description?: string;
  /** Child keys or indexes rendered as rows of their own (their diagnostics show there). */
  childKeys?: ReadonlyArray<string | number>;
  /** Omitted: no remove control (a read-only name, the access table's "/"). */
  onRemove?: () => void;
  /** A nested group (object, list of objects, map) rather than a single control. */
  group?: boolean;
  children?: ComponentChildren;
}

export function Row({ path, label, description, childKeys, onRemove, group, children }: RowProps) {
  const { diagnostics } = useForm();
  const mine = diagnosticsAt(diagnostics, path, childKeys);
  const bad = mine.some((d) => d.level === "error");
  return (
    <div class={`f-row${group ? " f-group" : ""}${bad ? " bad" : ""}`}>
      <div class="f-head">
        <span class="f-label">{label}</span>
        <Info text={description} label={label} />
        {onRemove && (
          <button type="button" class="f-x" aria-label={`Remove ${label}`} title={`Remove ${label}`} onClick={onRemove}>
            ×
          </button>
        )}
      </div>
      {/* A group's own problems (e.g. a missing key) read before its rows; a control's after it. */}
      {group && <Diagnostics list={mine} />}
      {children !== undefined && <div class="f-ctl">{children}</div>}
      {!group && <Diagnostics list={mine} />}
    </div>
  );
}

/** A value the form has no control for (an unknown key, or the wrong shape): shown as it is. */
export function Raw({ value }: { value: unknown }) {
  return <code class="f-raw">{JSON.stringify(value) ?? String(value)}</code>;
}
