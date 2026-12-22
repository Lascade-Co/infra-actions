// One file's editor: the EditDoc, the tool's checks on every change, the Form and the Output,
// and the draft notice. New files ask for the name first, so the file's path (and its draft) is
// fixed before editing starts. Retire (droplets only) replaces the panes until "Back to the form".
import { useMemo, useState } from "preact/hooks";
import { builtConfig, data } from "../data";
import { checkEdit } from "../model/validate";
import { fileRoute, toHash, type Section } from "../route";
import { EditDoc } from "./doc";
import { browserStorage, pendingDraft } from "./drafts";
import { fileOf, sectionOf, type EditorKind } from "./fields";
import { Form } from "./Form";
import { fieldAt } from "./schemaWalk";
import { crossFileHints, dropSelfLinks } from "./hints";
import { DraftNotice, EditorPanes, Output } from "./Output";
import { FileProblems, Retire } from "./Retire";

export interface EditorPageProps {
  section: Section | "account";
  name?: string;
  isNew: boolean;
  /** A droplet with no file (from the map): the new file starts with this name, without a profile. */
  adopt?: string;
}

const KIND: Record<EditorPageProps["section"], EditorKind> = { droplets: "droplet", profiles: "profile", account: "account", monitoring: "monitoring" };
const ONE: Record<Section, string> = { droplets: "droplet", profiles: "profile", monitoring: "monitoring profile" };
const monitoringName = new RegExp(String(fieldAt("monitoring", ["name"])!.schema.pattern));

export function EditorPage({ section, name, isNew, adopt }: EditorPageProps) {
  const kind = KIND[section];
  if (section === "account") return <FileEditor kind={kind} path={fileOf(kind, "")} name="" isNew={false} />;
  if (isNew) return <NewFile key={adopt ?? ""} section={section} adopt={adopt} />;
  const path = fileOf(kind, name ?? "");
  if (!(path in data.files)) {
    return (
      <div class="page ed-missing">
        <p class="callout">
          <b>There is no {path} on main.</b> <a href={toHash({ view: "list", section })}>All {section}</a>
        </p>
      </div>
    );
  }
  return <FileEditor key={path} kind={kind} path={path} name={name ?? ""} isNew={false} />;
}

/** Why a new file's name can't be used yet; undefined when it can. */
function nameProblem(section: Section, name: string): string | undefined {
  if (!name) return "Enter a name.";
  if (/[\s/\\]/.test(name)) return "A name has no spaces or slashes.";
  if (section !== "monitoring" && name === "new") return `"new" can't be a ${ONE[section]} name here.`;
  if (section === "monitoring" && !monitoringName.test(name)) return "Use a non-reserved name of up to 63 lowercase letters, digits or dashes. Start with a letter or digit.";
  return undefined;
}

function NewFile({ section, adopt }: { section: Section; adopt?: string }) {
  const kind = KIND[section];
  const exists = (n: string) => fileOf(kind, n) in data.files;
  const [chosen, setChosen] = useState<string | null>(adopt && !exists(adopt) ? adopt : null);
  const [draft, setDraft] = useState(adopt ?? "");
  const [tried, setTried] = useState(false);

  if (chosen !== null) {
    const path = fileOf(kind, chosen);
    return <FileEditor key={path} kind={kind} path={path} name={chosen} isNew onRename={() => setChosen(null)} />;
  }

  const n = draft.trim();
  const problem = nameProblem(section, n);
  const domain = builtConfig()?.account.email_domain;
  const start = (ev: Event) => {
    ev.preventDefault();
    setTried(true);
    if (!problem && !exists(n)) setChosen(n);
  };
  return (
    <div class="page">
      <form class="ed-name" onSubmit={start}>
        <h1>New {ONE[section]}</h1>
        <label for="ed-name">Name</label>
        <p class="out-note">
          {section === "droplets"
            ? "The droplet's full name, which is also its hostname. The file is droplets/<name>.yaml."
            : section === "monitoring"
              ? "Droplets select these defaults with monitoring: <name>. The file is monitoring/<name>.yaml."
              : "The profile's name, which droplets give as profile. The file is profiles/<name>.yaml."}
        </p>
        <div class="f-line">
          <input
            id="ed-name"
            class="f-in mono"
            value={draft}
            placeholder={section === "droplets" && domain ? `app.${domain}` : ""}
            autoComplete="off"
            spellcheck={false}
            aria-invalid={tried && (!!problem || exists(n))}
            onInput={(e) => setDraft(e.currentTarget.value)}
          />
          <button type="submit" class="out-btn primary">
            Start
          </button>
        </div>
        {n && exists(n) ? (
          <p class="out-note">
            {fileOf(kind, n)} already exists. <a href={toHash({ view: "edit", section, name: n, isNew: false })}>Open it</a>
          </p>
        ) : tried && problem ? (
          <p class="f-diag error">{problem}</p>
        ) : null}
      </form>
    </div>
  );
}

interface FileEditorProps {
  kind: EditorKind;
  path: string;
  name: string;
  isNew: boolean;
  /** New files only: go back to the name step. */
  onRename?(): void;
}

function FileEditor({ kind, path, name, isNew, onRename }: FileEditorProps) {
  const original = isNew ? null : (data.files[path] ?? null);
  const [doc, setDoc] = useState(() => (original === null ? EditDoc.fresh(kind, name) : EditDoc.parse(original, kind)));
  const [opened] = useState(() => doc.toString());
  const [text, setText] = useState(opened);
  // Bumped when a draft replaces the doc, so the form's per-row state starts over.
  const [generation, setGeneration] = useState(0);
  const [retiring, setRetiring] = useState(false);
  // A stored draft for this file waits for the person; until it is restored or discarded, Output doesn't save over it.
  const [pending, setPending] = useState(() => pendingDraft(browserStorage(), path, data.commit?.sha ?? null, original ?? opened));

  // Errors the checkout already has are not this edit's: checked once, against the untouched files.
  const baseline = useMemo(() => checkEdit(data.files, path, data.files[path] ?? null), [path]);
  const check = useMemo(() => checkEdit(data.files, path, text, baseline), [path, text, baseline]);
  const config = builtConfig();
  const section = kind === "account" ? undefined : sectionOf[kind];
  // The page's own hash: a new file is #<section>/new, else its fileRoute.
  const here = isNew && section ? toHash({ view: "edit", section, isNew: true }) : toHash(fileRoute(path) ?? { view: "map" });
  // The doc is edited in place, so `text` is what says it changed.
  const hints = useMemo(() => (config ? dropSelfLinks(crossFileHints(config, path, doc), here) : []), [config, path, doc, text, here]);

  const errors = check.forFile.filter((d) => d.level === "error").length + check.elsewhere.length;
  const waiting =
    doc.errors.length > 0 || check.blocking.length === 0 ? null : check.blocking.some((d) => d.file === path) ? "this-file" : "other-files";
  const repo = config?.account.github.infra_repo;

  const applyDraft = (t: string) => {
    setDoc(EditDoc.parse(t, kind));
    setText(t);
    setGeneration((g) => g + 1);
  };

  return (
    <div class="page editor">
      <div class="ed-head">
        {section ? (
          <a class="go" href={toHash({ view: "list", section })}>
            ← All {section}
          </a>
        ) : null}
        <h1 class="mono">{path}</h1>
        <div class="ed-actions">
          {isNew ? <span class="tag a">new file</span> : null}
          {onRename ? (
            <button type="button" class="out-btn" onClick={onRename}>
              Change name
            </button>
          ) : null}
          {kind === "droplet" && !isNew && !retiring ? (
            <button type="button" class="out-btn" onClick={() => setRetiring(true)}>
              Retire
            </button>
          ) : null}
        </div>
      </div>

      {retiring ? <Retire name={name} path={path} files={data.files} repo={repo} onBack={() => setRetiring(false)} /> : null}
      {/* Hidden, not unmounted, while retiring: the draft notice and Output keep what they opened with. */}
      <div hidden={retiring}>
        <DraftNotice key={path} path={path} found={pending} current={original ?? opened} onApply={applyDraft} onResolved={() => setPending(null)} />
        <EditorPanes
          errors={errors}
          form={
            <>
              <Form key={generation} kind={kind} doc={doc} diagnostics={check.forFile} monitoring={check.monitoring} onChange={() => setText(doc.toString())} readOnlyName={true} waiting={waiting} />
              {check.elsewhere.length > 0 ? (
                <div class="form ed-elsewhere">
                  <p class="callout">
                    <b>This edit breaks other files.</b> Each is its own PR: change it there, or undo this change.
                  </p>
                  <FileProblems list={check.elsewhere} />
                </div>
              ) : null}
            </>
          }
          output={<Output key={path} path={path} text={text} original={original} check={check} config={config} hints={hints} commit={data.commit} holdDraft={pending !== null} />}
        />
      </div>
    </div>
  );
}
