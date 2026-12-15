// web.access: path -> who chips. "/" is always there (no remove; written on its first edit if the
// file lacks it). A new path is checked against the schema's path rule and the existing paths
// before it is added; the loader's other path rules show on its row afterwards.
import { useState } from "preact/hooks";
import { accessPathProblem, seed } from "../fields";
import { Raw, Row, useForm } from "../Row";
import type { Path } from "../schemaWalk";
import { WhoChips } from "./WhoChips";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function AccessTable({ path, value }: { path: Path; value: unknown }) {
  const { doc, kind, config, self, change } = useForm();
  const droplets = (config?.droplets ?? []).map((d) => d.file.name);
  const [typed, setTyped] = useState("");
  const [tried, setTried] = useState(false);
  const map = isObject(value) ? value : {};
  const keys = Object.keys(map);
  const rows = keys.includes("/") ? keys : ["/", ...keys];
  const problem = typed.trim() ? accessPathProblem(typed, keys) : undefined;
  const add = () => {
    setTried(true);
    const t = typed.trim();
    if (!t || problem) return;
    doc.addKey(path, t, seed(kind, [...path, t]));
    setTyped("");
    setTried(false);
    change();
  };
  return (
    <div class="f-access">
      {rows.map((p) => {
        const at = [...path, p];
        const who = map[p];
        return (
          <Row
            key={p}
            path={at}
            label={p}
            onRemove={
              p === "/"
                ? undefined
                : () => {
                    doc.remove(at);
                    change();
                  }
            }
          >
            {who === undefined || Array.isArray(who) ? (
              <WhoChips
                label={p}
                context="web"
                value={who ?? []}
                account={config?.account}
                droplets={droplets}
                self={self}
                onChange={(list) => {
                  doc.set(at, list);
                  change();
                }}
              />
            ) : (
              <Raw value={who} />
            )}
          </Row>
        );
      })}
      <div class="f-add">
        <div class="f-line">
          <input
            class="f-in mono"
            aria-label="New path"
            aria-invalid={!!problem}
            autoComplete="off"
            autoCapitalize="off"
            spellcheck={false}
            placeholder="/path"
            value={typed}
            onInput={(e) => setTyped((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
          />
          <button type="button" class="f-plus" aria-label="Add path" title="Add path" disabled={!typed.trim()} onClick={add}>
            +
          </button>
        </div>
        {problem && (tried || typed.trim().length > 1) && <p class="f-diag error">{problem}</p>}
      </div>
    </div>
  );
}
