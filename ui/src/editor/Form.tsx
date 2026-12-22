// The schema-driven form for one infra file. It edits the EditDoc node by node (comments and key
// order survive) and calls onChange after every edit; the caller re-runs the checks and passes the
// file's diagnostics back in. Present keys render in document order, then + Add field.
import { useEffect, useState } from "preact/hooks";
import type { Diagnostic } from "../../../src/core/diagnostics.js";
import type { SchemaKind } from "../../../src/core/schema.js";
import { builtConfig, data } from "../data";
import { MonitoringDetails, ReleaseDigests } from "../Monitoring";
import { dropletCallers } from "../model/graph";
import type { MonitoringView } from "../model/monitoring";
import { sectionNames } from "./FileList";
import { AccessTable } from "./controls/AccessTable";
import { DropletPicker } from "./controls/DropletPicker";
import { EnumSelect } from "./controls/EnumSelect";
import { PortInput, PortList } from "./controls/PortInput";
import { Chips, WhoChips } from "./controls/WhoChips";
import type { EditDoc } from "./doc";
import { diagnosticsAt, seed, whoContext } from "./fields";
import { Diagnostics, FormContext, Raw, Row, useForm, type FormCtx } from "./Row";
import { fieldAt, optionalKeys, type FieldSchema, type Path } from "./schemaWalk";

export interface FormProps {
  kind: SchemaKind;
  doc: EditDoc;
  diagnostics: Diagnostic[];
  monitoring: MonitoringView[];
  onChange(): void;
  readOnlyName: boolean;
  /**
   * The tool's checks didn't run because files don't load (as in the CLI): this file, or only other
   * files. The caller passes it from the checkEdit it already ran, so a keystroke loads the checkout once.
   */
  waiting: "this-file" | "other-files" | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function Form({ kind, doc, diagnostics, monitoring, onChange, readOnlyName, waiting }: FormProps) {
  // The doc is edited in place; this re-renders the form after each edit.
  const [, setTick] = useState(0);
  const errors = doc.errors;
  const root = doc.get([]);
  const self = isObject(root) && typeof root.name === "string" ? root.name : "";
  if (errors.length > 0) {
    return (
      <div class="form">
        <div class="callout">
          <b>This file isn't valid YAML</b>, so the form can't edit it. Fix it on GitHub first.
          <ul class="f-diags">
            {errors.map((e, i) => (
              <li key={i} class="f-diag error">
                {e}
              </li>
            ))}
          </ul>
        </div>
      </div>
    );
  }
  const ctx: FormCtx = {
    kind,
    doc,
    diagnostics,
    readOnlyName,
    config: builtConfig(),
    self,
    change() {
      setTick((t) => t + 1);
      onChange();
    },
  };
  const top = isObject(root) ? Object.keys(root) : [];
  return (
    <FormContext.Provider value={ctx}>
      <div class="form">
        {/* What no row shows: no path, or under a key that isn't present. */}
        <Diagnostics list={diagnosticsAt(diagnostics, [], top)} />
        {doc.readOnlyReason ? (
          <div class="callout"><b>Read-only.</b> {doc.readOnlyReason}</div>
        ) : (
          <Fields path={[]} value={isObject(root) ? root : {}} />
        )}
        {waiting === "this-file" ? (
          <p class="f-note f-waiting">Other checks run once this file loads.</p>
        ) : waiting === "other-files" ? (
          <p class="f-note f-waiting">File checks couldn't run: other files don't load. Output lists them.</p>
        ) : null}
        {kind === "droplet" && monitoring[0] && <MonitoringDetails view={monitoring[0]} />}
        {kind !== "droplet" && monitoring.length > 0 && (
          <section class="monitoring">
            <b>{kind === "monitoring" ? "Droplets using this profile" : "Droplets requiring an agent"}</b>
            {monitoring.map((view) => (
              <details key={view.node}>
                <summary>{view.node}{view.frozen ? " (frozen)" : ""}{view.tracePending ? " · app tracing pending" : ""}</summary>
                <MonitoringDetails view={view} />
              </details>
            ))}
          </section>
        )}
        {kind === "monitoring" && !waiting && !monitoring.length && <p class="f-note">No droplet uses this profile.</p>}
        {kind === "droplet" && !doc.readOnlyReason && <CalledBy value={isObject(root) ? root : {}} />}
      </div>
    </FormContext.Provider>
  );
}

/** The rows of an object's present keys, then + Add field. */
function Fields({ path, value }: { path: Path; value: Record<string, unknown> }) {
  const present = Object.keys(value);
  return (
    <div class="f-fields">
      {present.map((k) => (
        <Field key={k} path={[...path, k]} label={k} value={value[k]} />
      ))}
      <AddField path={path} present={present} />
    </div>
  );
}

function AddField({ path, present, shorthand }: { path: Path; present: string[]; shorthand?: boolean }) {
  const { kind, doc, change } = useForm();
  const [open, setOpen] = useState(false);
  const keys = optionalKeys(kind, path, present);
  if (!keys.length) return null;
  return (
    <div class="f-addfield">
      <button type="button" class="f-more" aria-expanded={open} onClick={() => setOpen(!open)}>
        {shorthand ? "+ Add override" : "+ Add field"}
      </button>
      {shorthand && open && <p class="f-note">Adding a field converts the shorthand to a map and keeps the selected profile.</p>}
      {open && (
        <ul class="f-keys">
          {keys.map(({ key, description }) => (
            <li key={key}>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  doc.addKey(path, key, seed(kind, [...path, key]));
                  change();
                }}
              >
                <span class="mono">{key}</span>
                {description && <small>{description}</small>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** One present key (or list item): its row and the control that fits its schema. */
function Field({ path, label, value }: { path: Path; label: string; value: unknown }) {
  const { kind, doc, readOnlyName, change } = useForm();
  const f = fieldAt(kind, path, value);
  const remove = () => {
    doc.remove(path);
    change();
  };
  const set = (v: unknown) => {
    doc.set(path, v);
    change();
  };
  const row = { path, label, description: f?.description, onRemove: remove };
  const reason = doc.readOnlyAt(path);
  if (reason) {
    return <Row {...row} onRemove={undefined}><p class="f-note"><b>Read-only.</b> {reason}</p></Row>;
  }

  if (!f) return <Row {...row}><Raw value={value} /></Row>;

  if (path.length === 1 && path[0] === "name" && readOnlyName) {
    return (
      <Row {...row} onRemove={undefined}>
        <span class="f-ro mono">{String(value ?? "")}</span>
      </Row>
    );
  }

  const isList = f.schema.type === "array";
  if (isList || f.kind === "object" || f.kind === "map") {
    return <Group f={f} row={row} value={value} />;
  }
  if (f.kind === "enum") {
    return (
      <Row {...row}>
        <EnumSelect label={label} value={value} options={(f.schema.enum as unknown[]).map(String)} meanings={f.enumMeanings} onChange={set} />
      </Row>
    );
  }
  if (f.kind === "boolean") {
    return (
      <Row {...row}>
        <label class="f-check">
          <input type="checkbox" aria-label={path.join(".")} checked={value === true} onChange={(e) => set((e.target as HTMLInputElement).checked)} />
          <span>{value === true ? "yes" : "no"}</span>
        </label>
      </Row>
    );
  }
  if (f.kind === "port") {
    return (
      <Row {...row}>
        <PortInput label={label} value={value == null ? "" : String(value)} onChange={set} />
      </Row>
    );
  }
  return (
    <Row {...row}>
      <Scalar path={path} label={label} f={f} value={value} onChange={set} />
    </Row>
  );
}

/** A text-like value: free text, a number, or a known name (profile, droplet, swarm cluster). */
function Scalar({ path, label, f, value, onChange }: { path: Path; label: string; f: FieldSchema; value: unknown; onChange(v: unknown): void }) {
  const { kind, config, self } = useForm();
  if (value !== null && value !== undefined && typeof value === "object") return <Raw value={value} />;
  const text = value == null ? "" : String(value);
  const key = path.join(".");
  if (kind === "droplet" && key === "profile") {
    return <EnumSelect label={label} value={value} options={Object.keys(config?.profiles ?? {})} onChange={onChange} />;
  }
  if (f.kind === "monitoring-profile") {
    const options = config ? Object.keys(config.monitoringProfiles) : sectionNames(data.files, "monitoring");
    return (
      <>
        <EnumSelect label="Monitoring profile" value={value} options={options} onChange={onChange} />
        {!options.length && <p class="f-note">No monitoring profiles yet. <a href="#monitoring/new">Create one</a> or define settings on this droplet.</p>}
        {key === "monitoring" && <AddField path={path} present={["profile"]} shorthand />}
      </>
    );
  }
  if (f.kind === "agent-version") {
    const releases = config?.agentReleases;
    const release = releases?.[text];
    return (
      <>
        <EnumSelect label="Agent version" value={value} options={Object.keys(releases ?? {})} onChange={onChange} />
        {release ? <ReleaseDigests release={release} /> : <p class="f-note">Select an approved version from agent-releases/.</p>}
      </>
    );
  }
  if (kind === "droplet" && (key === "monitoring.service" || /^allow\.droplet\.\d+\.from$/.test(key))) {
    return <DropletPicker label={label} value={value} config={config} self={self} onChange={onChange} />;
  }
  if (f.schema.type === "integer" || f.schema.type === "number") {
    return <NumberInput label={label} value={value} onChange={onChange} />;
  }
  const clusters = kind === "droplet" && key === "swarm.cluster" ? [...new Set((config?.droplets ?? []).flatMap((d) => (d.file.swarm ? [d.file.swarm.cluster] : [])))] : [];
  const listId = clusters.length ? "f-clusters" : undefined;
  const long = typeof f.schema.maxLength === "number" && f.schema.maxLength > 200;
  return (
    <>
      {long ? (
        <textarea class="f-in" aria-label={label} rows={2} value={text} onInput={(e) => onChange((e.target as HTMLTextAreaElement).value)} />
      ) : (
        <input
          class={`f-in${f.kind === "string" ? "" : " mono"}`}
          aria-label={label}
          autoComplete="off"
          autoCapitalize="off"
          spellcheck={false}
          list={listId}
          value={text}
          onInput={(e) => onChange((e.target as HTMLInputElement).value)}
        />
      )}
      {listId && (
        <datalist id={listId}>
          {clusters.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      )}
    </>
  );
}

/** Numbers keep their own text while typed ("0." is not yet 0); a valid number is written as a number. */
function NumberInput({ label, value, onChange }: { label: string; value: unknown; onChange(v: unknown): void }) {
  const outer = value == null ? "" : String(value);
  const [text, setText] = useState(outer);
  useEffect(() => {
    if (Number(text) !== Number(outer) || (text === "") !== (outer === "")) setText(outer);
  }, [outer]);
  return (
    <input
      class="f-in mono"
      aria-label={label}
      inputMode="decimal"
      autoComplete="off"
      value={text}
      onInput={(e) => {
        const t = (e.target as HTMLInputElement).value;
        setText(t);
        const n = Number(t);
        onChange(t.trim() === "" ? null : Number.isFinite(n) ? n : t);
      }}
    />
  );
}

/** An object, a map or a list: a nested group of rows, or chips for a list of short values. */
function Group({ f, row, value }: { f: FieldSchema; row: { path: Path; label: string; description?: string; onRemove: () => void }; value: unknown }) {
  const { kind, doc, config, self, change } = useForm();
  const { path, label } = row;
  const isList = f.schema.type === "array";
  const set = (v: unknown) => {
    doc.set(path, v);
    change();
  };

  if (isList) {
    if (!Array.isArray(value)) return <Row {...row}><Raw value={value} /></Row>;
    const items = fieldAt(kind, [...path, 0]);
    // Lists of short values: chips (who-lists with suggestions, ports with the port field).
    if (f.kind === "who") {
      return (
        <Row {...row}>
          <WhoChips
            label={label}
            context={whoContext(path)}
            value={value}
            account={config?.account}
            droplets={(config?.droplets ?? []).map((d) => d.file.name)}
            self={self}
            onChange={set}
          />
        </Row>
      );
    }
    if (f.kind === "port") {
      return (
        <Row {...row}>
          <PortList label={label} value={value} onChange={set} />
        </Row>
      );
    }
    if (items && items.kind !== "object" && items.kind !== "map" && items.schema.type !== "array") {
      return (
        <Row {...row}>
          <Chips label={label} value={value} onChange={set} />
        </Row>
      );
    }
    // Lists of objects: one card per item, + adds one.
    const indexes = value.map((_, i) => i);
    return (
      <Row {...row} group childKeys={indexes}>
        <div class="f-items">
          {value.map((item, i) => (
            <Field key={i} path={[...path, i]} label={`${label} ${i + 1}`} value={item} />
          ))}
          <button
            type="button"
            class="f-more"
            onClick={() => {
              doc.set([...path, value.length], seed(kind, [...path, value.length]));
              change();
            }}
          >
            + Add {label}
          </button>
        </div>
      </Row>
    );
  }

  if (!isObject(value)) return <Row {...row}><Raw value={value} /></Row>;
  const keys = Object.keys(value);

  if (kind === "droplet" && path.length === 2 && path[0] === "web" && path[1] === "access") {
    return (
      <Row {...row} group childKeys={keys.includes("/") ? keys : ["/", ...keys]}>
        <AccessTable path={path} value={value} />
      </Row>
    );
  }

  if (f.kind === "map") {
    return (
      <Row {...row} group childKeys={keys}>
        <div class="f-fields">
          {keys.map((k) => (
            <Field key={k} path={[...path, k]} label={k} value={value[k]} />
          ))}
          <AddEntry
            label={label}
            keys={keys}
            onAdd={(k) => {
              doc.addKey(path, k, seed(kind, [...path, k]));
              change();
            }}
          />
        </div>
      </Row>
    );
  }

  return (
    <Row {...row} group childKeys={keys}>
      <Fields path={path} value={value} />
    </Row>
  );
}

/** + for a map entry (a group, a tunnel region, a service token): its key, then its value as a row. */
function AddEntry({ label, keys, onAdd }: { label: string; keys: string[]; onAdd(key: string): void }) {
  const [typed, setTyped] = useState("");
  const t = typed.trim();
  const taken = keys.includes(t);
  const add = () => {
    if (!t || taken) return;
    setTyped("");
    onAdd(t);
  };
  return (
    <div class="f-add">
      <div class="f-line">
        <input
          class="f-in mono"
          aria-label={`New ${label} key`}
          aria-invalid={taken}
          autoComplete="off"
          autoCapitalize="off"
          spellcheck={false}
          placeholder="name"
          value={typed}
          onInput={(e) => setTyped((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <button type="button" class="f-plus" aria-label={`Add to ${label}`} title="Add" disabled={!t || taken} onClick={add}>
          +
        </button>
      </div>
      {taken && <p class="f-diag error">{`"${t}" is already listed`}</p>}
    </div>
  );
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * Droplets only: who calls this droplet, from its own file. Read-only. Firewall callers are its
 * allow.droplet rules; droplet callers are droplet: entries in its web.access, which come in through
 * Cloudflare and the tunnel, not through a firewall port.
 */
function CalledBy({ value }: { value: Record<string, unknown> }) {
  const allow = isObject(value.allow) ? value.allow : {};
  const rules = Array.isArray(allow.droplet) ? allow.droplet.filter(isObject) : [];
  const callers = rules.filter((r) => typeof r.from === "string" && r.from);
  const web = isObject(value.web) && isObject(value.web.access) ? value.web.access : {};
  const viaCloudflare = dropletCallers(Object.entries(web).map(([path, who]) => ({ path, who: strings(who) })));
  return (
    <section class="f-calledby">
      <h3>Called by</h3>
      {callers.length > 0 && (
        <ul>
          {callers.map((r, i) => (
            <li key={i}>
              <a class="go" href={`#droplets/${r.from as string}`}>
                {r.from as string}
              </a>
              {Array.isArray(r.ports) && r.ports.length > 0 && <span class="mono"> {r.ports.map(String).join(", ")}</span>}
            </li>
          ))}
        </ul>
      )}
      {viaCloudflare.length > 0 && (
        <>
          <p class="f-note">Droplet callers in web.access, via Cloudflare by their public address (not a firewall rule):</p>
          <ul>
            {viaCloudflare.map((c) => (
              <li key={c.name}>
                <a class="go" href={`#droplets/${c.name}`}>
                  {c.name}
                </a>
                <span class="mono"> {c.paths.join(", ")}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {!callers.length && !viaCloudflare.length && <p class="f-note">No droplet calls it (allow.droplet, or droplet: in web.access).</p>}
    </section>
  );
}
