// Loader: an `infra` checkout -> typed InfraConfig, or precise diagnostics (file, dotted
// path, line).
//
// What the loader checks (single-file rules):
//   - the layout: account.yaml, droplets/<name>.yaml, profiles/<name>.yaml,
//     profiles/user-data/<file>, workers/<name>.yaml, monitoring/<name>.yaml and
//     agent-releases/<version>.yaml; unexpected entries in the data directories are errors (so a
//     droplet or Worker can never silently look like it has no file); no symlinks;
//   - YAML: one document per file, no duplicate keys;
//   - the JSON Schema of each file kind;
//   - rules inside one file the schema can't express: file name == name, ports, CIDRs,
//     who-list entries (ssh, web.access, owners, allow.tunnel), allow.tunnel route only with a service token, health (port; not with web), web.access paths (the root "/" is required; no duplicates once
//     lowercased and stripped of a trailing slash; no "*", "%" or "//"), reserved ssh-/vpc-
//     prefixes, monitor hostnames, a profile's user_data file, a Worker's owners and access paths.
//
// What it does NOT check (cross-file and account-dependent rules belong to src/checks):
// profile names exist, references to other droplets, group and service-token names, email
// domains, zones and one-level names, a hostname claimed by two files, swarm rules, UDP only
// for staff, everyone/ip: in ssh.

import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseAllDocuments, visit, type Alias, type Document, type Node as YamlNode, type YAMLMap } from "yaml";
import type { MonitoringInput, MonitoringProfile, ReleaseManifest } from "../monitoring/types.js";
import { DEFAULT_SNAPSHOT_BRANCH, DEFAULT_SSH_CONFIG_BRANCH, RESERVED_PREFIXES } from "./constants.js";
import type { Diagnostic } from "./diagnostics.js";
import { hasErrors } from "./diagnostics.js";
import type {
  AccessRule,
  AccountConfig,
  AllowSpec,
  DropletEntry,
  DropletFile,
  EnvName,
  HealthSpec,
  InfraConfig,
  MonitorSpec,
  Profile,
  ProfileFile,
  WebSpec,
  WorkerEntry,
  WorkerFile,
} from "./model.js";
import { ENV_NAMES } from "./model.js";
import { dottedPath, validate, type SchemaKind } from "./schema.js";
import { normPath, parseCidr, parsePort, parseWho, parseWhoEntry, snapshotBranchProblem, ValueError } from "./values.js";

export interface LoadResult {
  /** Present only when there are no error diagnostics. */
  config?: InfraConfig;
  diagnostics: Diagnostic[];
}

/** Relative path (forward slashes) -> file contents. */
export type InfraFiles = Record<string, string>;

export const ACCOUNT_FILE = "account.yaml";
export const DROPLETS_DIR = "droplets";
export const PROFILES_DIR = "profiles";
export const USER_DATA_DIR = "profiles/user-data";
export const WORKERS_DIR = "workers";
export const MONITORING_DIR = "monitoring";
export const AGENT_RELEASES_DIR = "agent-releases";
/** Files that may sit in the data folders without being data. */
const IGNORED_NAMES = new Set(["README.md", ".gitkeep"]);
const MAX_FILE_BYTES = 256 * 1024;
const oversizedFile = (file: string): Diagnostic => ({
  level: "error", code: "layout", file, message: `file is larger than ${MAX_FILE_BYTES} bytes`,
});

const DROPLET_FILE_RE = /^droplets\/([a-z0-9.-]+)\.yaml$/;
const PROFILE_FILE_RE = /^profiles\/([a-z0-9][a-z0-9-]*)\.yaml$/;
const USER_DATA_FILE_RE = /^profiles\/user-data\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;

// One flat folder of <identity>.yaml files, each checked against `kind`.
const FLAT_DATA = [
  { dir: WORKERS_DIR, re: /^workers\/([a-z0-9][a-z0-9-]*)\.yaml$/, kind: "worker", format: "<worker name>" },
  { dir: MONITORING_DIR, re: /^monitoring\/([a-z0-9][a-z0-9-]{0,62})\.yaml$/, kind: "monitoring", format: "<profile>" },
  { dir: AGENT_RELEASES_DIR, re: /^agent-releases\/((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))\.yaml$/, kind: "agent-release", format: "<X.Y.Z>" },
] as const;

function flatLayout(spec: (typeof FLAT_DATA)[number], file: string): Diagnostic {
  if (spec.kind === "worker" && file === spec.dir) {
    // Ignored, it would make every file of the folder seem to be gone.
    return { level: "error", code: "layout", file, message: `${spec.dir} must be a folder of ${spec.format}.yaml files, not a file: move it into ${spec.dir}/ or remove it` };
  }
  return { level: "error", code: "layout", file, message: `${spec.dir}/ may only hold ${spec.format}.yaml files (lowercase, .yaml, no subdirectories)` };
}

// ---------- reading a directory ----------

/**
 * Reads account.yaml and the data directories (droplets/ and profiles/ recursively, so that stray
 * subdirectories are reported). The Worker, monitoring and release directories must be flat.
 * Symlinks and oversized files are reported, never followed or read: a pull request must not be
 * able to make the tool read other files.
 */
export async function readInfraDir(dir: string): Promise<{ files: InfraFiles; diagnostics: Diagnostic[] }> {
  const files: InfraFiles = {};
  const diagnostics: Diagnostic[] = [];
  const readOne = async (rel: string, flat?: (typeof FLAT_DATA)[number]) => {
    const abs = join(dir, rel);
    const st = await lstat(abs);
    if (st.isSymbolicLink()) {
      diagnostics.push({ level: "error", code: "layout", file: rel, message: "symlinks are not allowed in the infra repo" });
    } else if (flat && rel === flat.dir && !st.isDirectory()) {
      diagnostics.push(flat.kind === "worker" ? flatLayout(flat, rel) : { level: "error", code: "layout", file: rel, message: "not a directory" });
    } else if (flat && rel !== flat.dir && (st.isDirectory() || !flat.re.test(rel))) {
      if (!st.isFile() || !IGNORED_NAMES.has(rel.slice(flat.dir.length + 1))) diagnostics.push(flatLayout(flat, rel));
    } else if (st.isDirectory()) {
      for (const name of (await readdir(abs)).sort()) await readOne(`${rel}/${name}`, flat);
    } else if (!st.isFile()) {
      diagnostics.push({ level: "error", code: "layout", file: rel, message: "not a regular file" });
    } else if (st.size > MAX_FILE_BYTES) {
      diagnostics.push(oversizedFile(rel));
    } else {
      files[rel] = await readFile(abs, "utf8");
    }
  };
  for (const top of [ACCOUNT_FILE, DROPLETS_DIR, PROFILES_DIR, WORKERS_DIR, MONITORING_DIR, AGENT_RELEASES_DIR]) {
    const flat = FLAT_DATA.find(({ dir }) => dir === top);
    try {
      await lstat(join(dir, top));
    } catch (e) {
      if (flat && (e as NodeJS.ErrnoException).code !== "ENOENT") {
        diagnostics.push({ level: "error", code: "layout", file: top, message: "could not inspect directory" });
        continue;
      }
      // A missing account.yaml is reported once, by loadInfraFiles (which also sees in-memory
      // file maps); profiles/, workers/, monitoring/ and agent-releases/ are optional.
      if (top === DROPLETS_DIR) diagnostics.push({ level: "error", code: "layout", file: top, message: "missing" });
      continue;
    }
    await readOne(top, flat);
  }
  return { files, diagnostics };
}

export async function loadInfraDir(dir: string): Promise<LoadResult> {
  const { files, diagnostics } = await readInfraDir(dir);
  const res = loadInfraFiles(files);
  const all = [...diagnostics, ...res.diagnostics];
  return hasErrors(all) ? { diagnostics: all } : { config: res.config!, diagnostics: all };
}

// ---------- parsing ----------

interface Parsed {
  data: unknown;
  doc: Document;
  lines: LineCounter;
}

class FileCtx {
  constructor(
    readonly file: string,
    readonly out: Diagnostic[],
    private readonly parsed?: Parsed,
    readonly droplet?: string,
  ) {}

  lineOf(segments: ReadonlyArray<string | number>): number | undefined {
    if (!this.parsed) return undefined;
    // The deepest node that exists along the path.
    for (let n = segments.length; n >= 0; n--) {
      const node = this.parsed.doc.getIn(segments.slice(0, n), true) as { range?: [number, number, number] } | undefined;
      if (node && node.range) return this.parsed.lines.linePos(node.range[0]).line;
    }
    return undefined;
  }

  err(segments: ReadonlyArray<string | number>, message: string, code = "invalid") {
    const path = dottedPath(segments);
    this.out.push({
      level: "error",
      code,
      file: this.file,
      ...(path ? { path } : {}),
      ...(this.lineOf(segments) !== undefined ? { line: this.lineOf(segments) } : {}),
      ...(this.droplet ? { droplet: this.droplet } : {}),
      message,
    });
  }

  warn(segments: ReadonlyArray<string | number>, message: string, code = "warning") {
    const path = dottedPath(segments);
    this.out.push({ level: "warning", code, file: this.file, ...(path ? { path } : {}), message });
  }
}

// Tags that turn into plain JSON data.
const PLAIN_TAGS = new Set(["str", "int", "float", "bool", "null", "map", "seq"].map((t) => `tag:yaml.org,2002:${t}`));

const MERGE_TAG = "tag:yaml.org,2002:merge";
interface YamlDataProblem {
  message: string;
  line?: number;
}

function plainDataProblem(doc: Document, lines: LineCounter): YamlDataProblem | undefined {
  let problem: YamlDataProblem | undefined;
  const at = (node: { range?: [number, number, number] | null }) => node.range ? lines.linePos(node.range[0]).line : undefined;
  const merge = (node: Parameters<typeof at>[0]) => {
    problem = { line: at(node), message: "YAML merge keys are not allowed in monitoring data" };
    return visit.BREAK;
  };
  // YAML 1.1 can register an implicit merge tag despite merge: false. Resolved
  // merge keys have a symbol value, and plain << keys still merge in that schema.
  const implicitMerge = doc.schema.tags.some((tag) => tag.tag === MERGE_TAG && tag.default);
  visit(doc, {
    Pair(_key, { key }) {
      if (implicitMerge && isScalar(key) && key.value === "<<" && (!key.type || key.type === "PLAIN")) return merge(key);
      return undefined;
    },
    Node(_key, node) {
      if (node.tag === MERGE_TAG || (isScalar(node) && typeof node.value === "symbol" && node.value.description === "<<")) return merge(node);
      if (!problem && node.tag !== undefined && !PLAIN_TAGS.has(node.tag)) problem = { line: at(node), message: "monitoring data takes plain JSON tags only" };
      return undefined;
    },
  });
  if (problem) return problem;
  // Even an allowlisted tag can fail to resolve and silently leave plain text.
  const unresolved = doc.warnings.find((w) => w.code === "TAG_RESOLVE_FAILED");
  return unresolved && { line: lines.linePos(unresolved.pos[0]).line, message: "YAML tags in monitoring data must resolve" };
}

/** Each alias -> the node it names: the last node with that anchor before it, as the yaml library resolves it. */
function aliasTargets(doc: Document): Map<Alias, YamlNode> {
  const anchors = new Map<string, YamlNode>();
  const targets = new Map<Alias, YamlNode>();
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) {
        const target = anchors.get(node.source);
        if (target) targets.set(node, target);
      } else if (node.anchor) anchors.set(node.anchor, node);
    },
  });
  return targets;
}

/** Detect a direct or merged `monitoring` key on the root before conversion. Never scan unrelated values for a match. */
function optsIntoMonitoring(doc: Document): boolean {
  const root = doc.contents;
  if (!isMap(root)) return false;
  const targets = aliasTargets(doc);
  const deref = (node: unknown): unknown => (isAlias(node) ? targets.get(node) : node);
  // A resolved merge key holds the << symbol. YAML 1.1 also merges a plain << key that carries another tag such as !!str.
  const implicitMerge = doc.schema.tags.some((tag) => tag.tag === MERGE_TAG && tag.default);
  const isMergeKey = (key: unknown) =>
    isScalar(key) &&
    ((typeof key.value === "symbol" && key.value.description === "<<") ||
      (implicitMerge && key.value === "<<" && (!key.type || key.type === "PLAIN")));

  // Direct collection keys become YAML text. Merged keys pass through a JS Map and are coerced to
  // property names: [monitoring] works, but longer arrays add commas. Visit each singleton chain once.
  const keySequences = new Set<YamlNode>();
  const isMonitoringKey = (key: unknown, merged: boolean): boolean => {
    let name = deref(key);
    while (merged && isSeq(name) && name.items.length === 1) {
      if (keySequences.has(name)) return false;
      keySequences.add(name);
      name = deref(name.items[0]);
    }
    if (!isScalar(name)) return false;
    const { value } = name;
    if (value === "monitoring") return true;
    // Node decodes !!binary as Buffer. A direct alias to an object keeps its `*anchor` spelling.
    return (merged || !isAlias(key)) && value instanceof Uint8Array && value.length === "monitoring".length && String(value) === "monitoring";
  };

  // Set iteration visits maps added during it: each merged map and each merge sequence is read once.
  const merged = new Set<YAMLMap>();
  const mergeSequences = new Set<YamlNode>();
  const scan = (map: YAMLMap, fromMerge: boolean): boolean => {
    for (const { key, value } of map.items) {
      if (!isMergeKey(key)) {
        if (isMonitoringKey(key, fromMerge)) return true;
        continue;
      }
      const source = deref(value);
      if (isMap(source)) merged.add(source);
      else if (isSeq(source) && !mergeSequences.has(source)) {
        mergeSequences.add(source);
        for (const item of source.items) {
          const entry = deref(item);
          if (isMap(entry)) merged.add(entry);
        }
      }
    }
    return false;
  };
  if (scan(root, false)) return true;
  for (const map of merged) if (scan(map, true)) return true;
  return false;
}

// Monitoring profiles, agent releases and any droplet or account file whose root has or obtains a monitoring key
// must be plain data: no merge (explicit or YAML 1.1), no tag that is not JSON, no unresolved tag. All of that
// is decided on the YAML tree before conversion. Any other file, merges and unknown tags included, loads as before.
function parseYaml(file: string, text: string, out: Diagnostic[], strict = false): Parsed | undefined {
  const lines = new LineCounter();
  const docs = parseAllDocuments(text, { uniqueKeys: true, merge: false, lineCounter: lines, prettyErrors: false });
  if (!Array.isArray(docs)) {
    out.push({ level: "error", code: "yaml", file, message: "file is empty" });
    return undefined;
  }
  if (docs.length !== 1) {
    out.push({ level: "error", code: "yaml", file, message: `file has ${docs.length} YAML documents; exactly one is allowed` });
    return undefined;
  }
  const doc = docs[0]!;
  if (doc.errors.length) {
    for (const e of doc.errors) {
      out.push({ level: "error", code: "yaml", file, line: lines.linePos(e.pos[0]).line, message: e.message.split("\n")[0]! });
    }
    // An unquoted * key in a Worker's access reads as a YAML alias, and the parser's message doesn't say so.
    const star = file.startsWith(`${WORKERS_DIR}/`) ? /^\s*(\*[^\s:]*)\s*:/m.exec(text)?.[1] : undefined;
    if (star) out[out.length - doc.errors.length]!.message += `; a name starting with * needs quotes: put quotes around it: "${star}"`;
    return undefined;
  }
  const problem = plainDataProblem(doc, lines);
  const reject = (p: NonNullable<typeof problem>): undefined => {
    out.push({ level: "error", code: "yaml", file, ...(p.line ? { line: p.line } : {}), message: p.message });
    return undefined;
  };
  if (problem && (strict || optsIntoMonitoring(doc))) return reject(problem);
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 50 });
  } catch (e) {
    // Alias limits and unresolved aliases can fail at conversion, not at parse time.
    out.push({ level: "error", code: "yaml", file, message: e instanceof Error ? e.message.split("\n")[0]! : "cannot convert YAML to data" });
    return undefined;
  }
  // Backstop: the tree walk found no monitoring key, yet the converted data has one.
  if (problem && typeof data === "object" && data !== null && Object.hasOwn(data, "monitoring")) return reject(problem);
  return { data, doc, lines };
}

function schemaCheck(kind: SchemaKind, ctx: FileCtx, data: unknown): boolean {
  const issues = validate(kind, data);
  for (const i of issues) ctx.err(i.segments, i.message, "schema");
  return issues.length === 0;
}

/** Validates and converts every file. Pure: no file system access. */
export function loadInfraFiles(files: InfraFiles): LoadResult {
  const diagnostics: Diagnostic[] = [];
  const userData = new Map<string, string>();
  const profileFiles: Array<[string, string]> = [];
  const dropletFiles: Array<[string, string]> = [];
  const flatFiles: Array<[(typeof FLAT_DATA)[number], string, string]> = [];
  // No prototype: a lookup of "constructor" or "__proto__" must be a miss, never an inherited member.
  const monitoringProfiles: InfraConfig["monitoringProfiles"] = Object.create(null);
  const agentReleases: InfraConfig["agentReleases"] = Object.create(null);

  for (const rel of Object.keys(files).sort()) {
    const base = rel.split("/").pop()!;
    if (rel === ACCOUNT_FILE) continue;
    const flat = FLAT_DATA.find(({ dir }) => rel === dir || rel.startsWith(`${dir}/`));
    if (flat) {
      if (IGNORED_NAMES.has(rel.slice(flat.dir.length + 1))) continue;
      const identity = flat.re.exec(rel)?.[1];
      if (identity === undefined) diagnostics.push(flatLayout(flat, rel));
      else flatFiles.push([flat, rel, identity]);
      continue;
    }
    if (IGNORED_NAMES.has(base) && (rel.startsWith(`${DROPLETS_DIR}/`) || rel.startsWith(`${PROFILES_DIR}/`))) continue;
    if (USER_DATA_FILE_RE.test(rel)) userData.set(USER_DATA_FILE_RE.exec(rel)![1]!, files[rel]!);
    else if (PROFILE_FILE_RE.test(rel)) profileFiles.push([rel, files[rel]!]);
    else if (DROPLET_FILE_RE.test(rel)) dropletFiles.push([rel, files[rel]!]);
    else if (rel.startsWith(`${DROPLETS_DIR}/`)) {
      diagnostics.push({
        level: "error",
        code: "layout",
        file: rel,
        message: "droplets/ may only hold <droplet name>.yaml files (lowercase, .yaml, no subdirectories)",
      });
    } else if (rel.startsWith(`${PROFILES_DIR}/`)) {
      diagnostics.push({
        level: "error",
        code: "layout",
        file: rel,
        message: "profiles/ may only hold <profile>.yaml files and cloud-init files in profiles/user-data/",
      });
    }
    // Anything else in the checkout (README, workflows...) is not the tool's business.
  }

  // account.yaml
  let account: AccountConfig | undefined;
  if (files[ACCOUNT_FILE] === undefined) {
    diagnostics.push({ level: "error", code: "layout", file: ACCOUNT_FILE, message: "missing" });
  } else {
    const parsed = parseYaml(ACCOUNT_FILE, files[ACCOUNT_FILE]!, diagnostics);
    if (parsed) {
      const ctx = new FileCtx(ACCOUNT_FILE, diagnostics, parsed);
      if (schemaCheck("account", ctx, parsed.data)) account = toAccount(parsed.data as RawAccount, ctx);
    }
  }

  // profiles
  const profiles: Record<string, Profile> = {};
  const usedUserData = new Set<string>();
  for (const [rel, text] of profileFiles) {
    const parsed = parseYaml(rel, text, diagnostics);
    if (!parsed) continue;
    const ctx = new FileCtx(rel, diagnostics, parsed);
    if (!schemaCheck("profile", ctx, parsed.data)) continue;
    const p = parsed.data as ProfileFile;
    const fileName = PROFILE_FILE_RE.exec(rel)![1]!;
    let ok = true;
    if (p.name !== fileName) {
      ctx.err(["name"], `name "${p.name}" must equal the file name "${fileName}"`, "file-name");
      ok = false;
    }
    const ud = userData.get(p.user_data);
    usedUserData.add(p.user_data);
    if (ud === undefined) {
      ctx.err(["user_data"], `${USER_DATA_DIR}/${p.user_data} does not exist`, "user-data");
      ok = false;
    } else if (!ud.startsWith("#cloud-config")) {
      ctx.err(["user_data"], `${USER_DATA_DIR}/${p.user_data} must start with #cloud-config`, "user-data");
      ok = false;
    }
    if (ok && ud !== undefined) profiles[p.name] = { ...p, userDataText: ud, source: rel };
  }
  for (const name of userData.keys()) {
    if (!usedUserData.has(name)) {
      diagnostics.push({ level: "warning", code: "unused-user-data", file: `${USER_DATA_DIR}/${name}`, message: "no profile uses this file" });
    }
  }

  // workers (YAML as in a droplet file), monitoring profiles and agent releases (data only, so tags such as !include are errors)
  const workers: WorkerEntry[] = [];
  for (const [spec, rel, identity] of flatFiles) {
    const text = files[rel]!;
    if (text.length > MAX_FILE_BYTES || new TextEncoder().encode(text).byteLength > MAX_FILE_BYTES) {
      diagnostics.push(oversizedFile(rel));
      continue;
    }
    const parsed = parseYaml(rel, text, diagnostics, spec.kind !== "worker");
    if (!parsed) continue;
    const ctx = new FileCtx(rel, diagnostics, parsed);
    if (spec.kind === "worker") {
      const rawName = (parsed.data as { name?: unknown } | null)?.name;
      const nameOk = typeof rawName !== "string" || rawName === identity;
      if (!nameOk) ctx.err(["name"], `name "${String(rawName)}" must equal the file name "${identity}"`, "file-name");
      if (!schemaCheck("worker", ctx, parsed.data) || !nameOk) continue;
      const before = diagnostics.length;
      const file = toWorker(parsed.data as RawWorker, ctx);
      if (!diagnostics.slice(before).some((d) => d.level === "error")) workers.push({ file, source: rel });
      continue;
    }
    if (!schemaCheck(spec.kind, ctx, parsed.data)) continue;
    if (spec.kind === "monitoring") {
      const profile = parsed.data as MonitoringProfile;
      if (profile.name !== identity) ctx.err(["name"], `name "${profile.name}" must equal the file name "${identity}"`, "file-name");
      else monitoringProfiles[identity] = profile;
    } else {
      const release = parsed.data as ReleaseManifest;
      if (release.version !== identity) ctx.err(["version"], `version "${release.version}" must equal the file name "${identity}"`, "file-name");
      else agentReleases[identity] = release;
    }
  }
  workers.sort((a, b) => a.file.name.localeCompare(b.file.name));

  // droplets
  const droplets: DropletEntry[] = [];
  for (const [rel, text] of dropletFiles) {
    const fileName = DROPLET_FILE_RE.exec(rel)![1]!;
    const parsed = parseYaml(rel, text, diagnostics);
    if (!parsed) continue;
    const ctx = new FileCtx(rel, diagnostics, parsed, fileName);
    // Checked before the schema, so a renamed file is reported even when it has other problems.
    const rawName = (parsed.data as { name?: unknown } | null)?.name;
    const nameOk = typeof rawName !== "string" || rawName === fileName;
    if (!nameOk) ctx.err(["name"], `name "${String(rawName)}" must equal the file name "${fileName}"`, "file-name");
    if (!schemaCheck("droplet", ctx, parsed.data) || !nameOk) continue;
    const before = diagnostics.length;
    const file = toDroplet(parsed.data as RawDroplet, ctx);
    if (diagnostics.slice(before).some((d) => d.level === "error")) continue;
    droplets.push({ file, source: rel });
  }
  droplets.sort((a, b) => a.file.name.localeCompare(b.file.name));

  if (hasErrors(diagnostics) || !account) return { diagnostics };
  return { config: { account, profiles, monitoringProfiles, agentReleases, droplets, workers }, diagnostics };
}

// ---------- account ----------

type RawAccount = Omit<AccountConfig, "cloudflare" | "github" | "ssh_config" | "groups" | "external_people" | "oneuptime"> & {
  groups?: Record<string, string[]>;
  external_people?: string[];
  oneuptime?: Omit<NonNullable<AccountConfig["oneuptime"]>, "probes"> & { probes?: Record<string, string> };
  cloudflare: Omit<AccountConfig["cloudflare"], "guards" | "protect_worker_previews"> & {
    guards?: Partial<AccountConfig["cloudflare"]["guards"]>;
    protect_worker_previews?: boolean;
  };
  github: { infra_repo: string; ssh_config_branch?: string; ssh_config_file?: string; snapshot_branch?: string };
  ssh_config: { title: string; user?: string };
};

function toAccount(raw: RawAccount, ctx: FileCtx): AccountConfig {
  const cf = raw.cloudflare;
  for (const env of ENV_NAMES) {
    const region = raw.digitalocean.regions[env];
    if (!(region in cf.tunnels)) {
      ctx.err(["digitalocean", "regions", env], `region "${region}" has no tunnel in cloudflare.tunnels`, "region-without-tunnel");
    }
  }
  const ids = Object.values(cf.service_tokens);
  if (new Set(ids).size !== ids.length) ctx.err(["cloudflare", "service_tokens"], "two names point at the same service token id", "invalid");
  const ssh_config_branch = raw.github.ssh_config_branch ?? DEFAULT_SSH_CONFIG_BRANCH;
  const snapshot_branch = raw.github.snapshot_branch ?? DEFAULT_SNAPSHOT_BRANCH;
  const snapshotProblem = snapshotBranchProblem(snapshot_branch, ssh_config_branch);
  if (snapshotProblem) ctx.err(["github", "snapshot_branch"], snapshotProblem, "snapshot-branch");
  const { oneuptime, ...rest } = raw;
  return {
    ...rest,
    ...(oneuptime ? { oneuptime: { ...oneuptime, probes: { ...(oneuptime.probes ?? {}) } } } : {}),
    cloudflare: {
      ...cf,
      zones: [...cf.zones].sort(),
      guards: {
        max_deletes: cf.guards?.max_deletes ?? 20,
        max_delete_fraction: cf.guards?.max_delete_fraction ?? 0.3,
        max_tunnel_deletes: cf.guards?.max_tunnel_deletes ?? 5,
        allow_emptying_tunnels: cf.guards?.allow_emptying_tunnels ?? false,
        max_worker_deletes: cf.guards?.max_worker_deletes ?? 5,
      },
      protect_worker_previews: cf.protect_worker_previews ?? false,
    },
    github: {
      infra_repo: raw.github.infra_repo,
      ssh_config_branch,
      ssh_config_file: raw.github.ssh_config_file ?? "ssh_config",
      snapshot_branch,
    },
    ssh_config: { title: raw.ssh_config.title, user: raw.ssh_config.user ?? "ubuntu" },
    email_domain: raw.email_domain.toLowerCase(),
    // The domain of each email, and the reserved names staff/everyone, are checked in src/checks.
    groups: Object.fromEntries(
      Object.entries(raw.groups ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        // Lowercased, in file order (so a check can point at groups.<name>[i]); desired.ts deduplicates and sorts.
        .map(([name, emails]) => [name, emails.map((e) => e.toLowerCase())]),
    ),
    external_people: (raw.external_people ?? []).map((e) => e.toLowerCase()),
  };
}

// ---------- droplet ----------

interface RawDroplet {
  name: string;
  description?: string;
  profile?: string;
  env?: EnvName;
  frozen?: boolean;
  ssh: string[];
  owners?: string[];
  health?: { http?: string; tcp?: number };
  web?: {
    origin?: string;
    hostnames?: string[];
    access: Record<string, string[]>;
    health_path?: string;
    health_accept_app_404?: boolean;
  };
  monitors?: Array<{ type?: "http"; hostname: string; path?: string; accept_app_404?: boolean }>;
  monitoring?: MonitoringInput;
  allow?: {
    droplet?: Array<{ from: string; ports: string[]; note?: string }>;
    tunnel?: Array<{ route?: string; port: string; who: string[]; note?: string }>;
    ip?: Array<{ from: string; ports: string[]; note?: string }>;
  };
  swarm?: { cluster: string; role?: "manager" | "worker"; encrypted_overlay?: boolean };
  firewall?: "enforce";
  tunnel?: string;
}

const isReserved = (h: string) => RESERVED_PREFIXES.some((p) => h.startsWith(p));

function value<T>(ctx: FileCtx, segments: Array<string | number>, f: () => T): T | undefined {
  try {
    return f();
  } catch (e) {
    if (e instanceof ValueError) {
      ctx.err(segments, e.message);
      return undefined;
    }
    throw e;
  }
}

/** The path rules of one access map (web.access, or one block of a Worker file's access). `at` is where it sits. */
function accessRules(raw: Record<string, string[]>, at: Array<string | number>, ctx: FileCtx): AccessRule[] {
  const access: AccessRule[] = [];
  const seen = new Map<string, string>();
  for (const [path, who] of Object.entries(raw)) {
    const here = [...at, path];
    const n = normPath(path);
    if (path.includes("//")) ctx.err(here, `"${path}" has an empty segment (//)`, "web-access-path");
    if (path.includes("*")) {
      ctx.err(here, `"${path}": wildcards are not allowed (in Cloudflare Access a * changes what a path covers: /a/* does not cover /a); a path already covers everything under it`, "web-access-path");
    }
    if (path.includes("%")) {
      ctx.err(here, `"${path}": percent-encoded characters are not allowed (Access compares the path as sent, without decoding it)`, "web-access-path");
    }
    const dup = seen.get(n);
    if (dup !== undefined) {
      ctx.err(here, `"${path}" is the same path as "${dup}" (paths are compared without case and without a trailing slash, as Access does)`, "web-access-duplicate");
    } else seen.set(n, path);
    who.forEach((w, j) => value(ctx, [...here, j], () => parseWhoEntry(w)));
    access.push({ path, who: [...who] });
  }
  if (!seen.has("")) {
    ctx.err(at, `${dottedPath(at)} needs "/": who may reach the whole site (e.g. "/": [staff] for an internal tool, "/": [everyone] for a public site)`, "web-access-root");
  }
  return access;
}

function toWeb(raw: NonNullable<RawDroplet["web"]>, name: string, ctx: FileCtx): WebSpec {
  const hostnames = raw.hostnames ?? [];
  hostnames.forEach((h, i) => {
    if (isReserved(h)) ctx.err(["web", "hostnames", i], `${h}: names starting with ${RESERVED_PREFIXES.join(" or ")} are generated by the tool`);
    if (h === name) ctx.err(["web", "hostnames", i], `${h} is the droplet's own name; list only extra hostnames`);
  });

  const access = accessRules(raw.access, ["web", "access"], ctx);

  return {
    ...(raw.origin !== undefined ? { origin: raw.origin } : {}),
    hostnames: [...hostnames],
    access,
    ...(raw.health_path !== undefined ? { health_path: raw.health_path } : {}),
    health_accept_app_404: raw.health_accept_app_404 ?? false,
  };
}

function toAllow(raw: RawDroplet["allow"], name: string, ctx: FileCtx): AllowSpec {
  const ports = (list: string[], at: Array<string | number>) =>
    list.map((p, j) => value(ctx, [...at, j], () => parsePort(p))).filter((x) => x !== undefined);
  const droplet = (raw?.droplet ?? []).map((d, i) => {
    if (d.from === name) ctx.err(["allow", "droplet", i, "from"], "a droplet can't list itself as a caller");
    return { from: d.from, ports: ports(d.ports, ["allow", "droplet", i, "ports"]), ...(d.note ? { note: d.note } : {}) };
  });
  const routes = new Set<string>();
  const tunnel = (raw?.tunnel ?? []).flatMap((t, i) => {
    const port = value(ctx, ["allow", "tunnel", i, "port"], () => parsePort(t.port));
    const who = t.who.map((w, j) => value(ctx, ["allow", "tunnel", i, "who", j], () => parseWho(w))).filter((x) => x !== undefined);
    if (port && port.from !== port.to) ctx.err(["allow", "tunnel", i, "port"], "allow.tunnel takes one port, not a range");
    // Decision 38: the route is only for service tokens (people come in over WARP).
    const hasToken = t.who.some((w) => w.startsWith("service-token:"));
    if (t.route !== undefined) {
      if (!hasToken) {
        ctx.err(
          ["allow", "tunnel", i, "route"],
          `route ${t.route} is unused: who has no service-token:<name>, and people reach the port over WARP, not through a route. Remove route`,
          "route-unused",
        );
      }
      if (isReserved(t.route)) ctx.err(["allow", "tunnel", i, "route"], `${t.route}: names starting with ${RESERVED_PREFIXES.join(" or ")} are generated by the tool`);
      if (routes.has(t.route)) ctx.err(["allow", "tunnel", i, "route"], `duplicate tunnel route ${t.route}`);
      routes.add(t.route);
    } else if (hasToken) {
      // The schema says so first; kept for droplet files built in code.
      ctx.err(["allow", "tunnel", i], "route is required when who has a service-token: the hostname the service tokens use", "route-missing");
    }
    return port ? [{ ...(t.route !== undefined ? { route: t.route } : {}), port, who, ...(t.note ? { note: t.note } : {}) }] : [];
  });
  const ip = (raw?.ip ?? []).flatMap((x, i) => {
    const from = value(ctx, ["allow", "ip", i, "from"], () => parseCidr(x.from));
    return from ? [{ from, ports: ports(x.ports, ["allow", "ip", i, "ports"]), ...(x.note ? { note: x.note } : {}) }] : [];
  });
  return { droplet, tunnel, ip };
}

/** health: http "<port><path>" or tcp <port> (the schema allows exactly one of them). */
function toHealth(raw: NonNullable<RawDroplet["health"]>, hasWeb: boolean, ctx: FileCtx): HealthSpec | undefined {
  if (hasWeb) {
    ctx.err(
      ["health"],
      "health is for droplets without web: a site is monitored on its own name and its hostnames at web.health_path (remove health, or set web.health_path)",
      "health-with-web",
    );
  }
  if (raw.tcp !== undefined) return { type: "tcp", port: raw.tcp, raw: String(raw.tcp) };
  const http = raw.http ?? "";
  const slash = http.indexOf("/");
  const port = Number(http.slice(0, slash));
  if (slash < 1 || !Number.isInteger(port) || port < 1 || port > 65535) {
    ctx.err(["health", "http"], `"${http}": the port must be 1-65535, followed by the path (e.g. 8080/healthz)`);
    return undefined;
  }
  return { type: "http", port, path: http.slice(slash), raw: http };
}

function toDroplet(raw: RawDroplet, ctx: FileCtx): DropletFile {
  const web = raw.web ? toWeb(raw.web, raw.name, ctx) : undefined;
  raw.ssh.forEach((w, i) => value(ctx, ["ssh", i], () => parseWhoEntry(w)));
  // Syntax only; which kinds owners may name (groups and emails) is checked in src/checks.
  raw.owners?.forEach((w, i) => value(ctx, ["owners", i], () => parseWhoEntry(w)));
  const health = raw.health ? toHealth(raw.health, !!web, ctx) : undefined;

  let monitors: MonitorSpec[] | undefined;
  if (raw.monitors) {
    const siteHosts = new Set(web ? [raw.name, ...web.hostnames] : []);
    monitors = raw.monitors.map((m, i) => {
      if (!siteHosts.has(m.hostname)) {
        ctx.err(["monitors", i, "hostname"], web ? `${m.hostname} is not one of this droplet's site hostnames` : "monitors need a web section");
      }
      return {
        type: m.type ?? "http",
        hostname: m.hostname,
        ...(m.path !== undefined ? { path: m.path } : {}),
        ...(m.accept_app_404 !== undefined ? { accept_app_404: m.accept_app_404 } : {}),
      };
    });
  }

  return {
    name: raw.name,
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    ...(raw.profile !== undefined ? { profile: raw.profile } : {}),
    ...(raw.env !== undefined ? { env: raw.env } : {}),
    frozen: raw.frozen ?? false,
    ssh: [...raw.ssh],
    ...(raw.owners ? { owners: [...raw.owners] } : {}),
    ...(web ? { web } : {}),
    ...(monitors ? { monitors } : {}),
    ...(raw.monitoring !== undefined ? { monitoring: raw.monitoring } : {}),
    ...(health ? { health } : {}),
    allow: toAllow(raw.allow, raw.name, ctx),
    ...(raw.swarm
      ? { swarm: { cluster: raw.swarm.cluster, role: raw.swarm.role ?? "worker", encrypted_overlay: raw.swarm.encrypted_overlay ?? false } }
      : {}),
    ...(raw.firewall !== undefined ? { firewall: raw.firewall } : {}),
    ...(raw.tunnel !== undefined ? { tunnel: raw.tunnel } : {}),
  };
}

/**
 * One droplet file given as data (e.g. built by src/export) -> DropletFile, with the same schema
 * and single-file rules as a file on disk (no line numbers). For code that builds droplet files.
 */
export function dropletFromData(data: unknown, source = "droplets/(in memory).yaml"): { file?: DropletFile; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const name = (data as { name?: unknown } | null)?.name;
  const ctx = new FileCtx(source, diagnostics, undefined, typeof name === "string" ? name : undefined);
  if (!schemaCheck("droplet", ctx, data)) return { diagnostics };
  const file = toDroplet(data as RawDroplet, ctx);
  return hasErrors(diagnostics) ? { diagnostics } : { file, diagnostics };
}

// ---------- worker ----------

interface RawWorker {
  name: string;
  description?: string;
  owners: string[];
  hostnames?: string[];
  access?: Record<string, Record<string, string[]>>;
  frozen?: boolean;
}

function toWorker(raw: RawWorker, ctx: FileCtx): WorkerFile {
  // Syntax only, as for droplets; which kinds owners may name is checked in src/checks.
  raw.owners.forEach((w, i) => value(ctx, ["owners", i], () => parseWhoEntry(w)));
  return {
    name: raw.name,
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    owners: [...raw.owners],
    hostnames: [...(raw.hostnames ?? [])],
    access: Object.entries(raw.access ?? {}).map(([pattern, rules]) => ({ pattern, rules: accessRules(rules, ["access", pattern], ctx) })),
    frozen: raw.frozen ?? false,
  };
}
