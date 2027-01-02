// The typed model of an `infra` checkout, as the loader returns it.
//
// These types mirror schema/*.schema.json. The schemas are the contract for the files;
// these types are the contract for the code. A change to one needs the same change to
// the other (test/core/schema.test.ts loads the example checkout through both).
//
// Values here are what the file says, after parsing and per-file normalisation only
// (ports parsed, CIDRs normalised). Defaults that depend on other fields (origin,
// protected paths, health path) are applied later, in core/desired.ts.

import type { AccountMonitoring, MonitoringInput, MonitoringProfile, ReleaseManifest } from "../monitoring/types.js";

/**
 * prod, staging or internal. Picks the region a droplet the tool creates goes to, and the old firewall
 * tag it is created with (decision 20). Optional otherwise; never written as a tag.
 */
export type EnvName = "prod" | "staging" | "internal";
export const ENV_NAMES: readonly EnvName[] = ["prod", "staging", "internal"];

export type Protocol = "tcp" | "udp";

/** `8443/tcp`, `5000/udp` or a range `8000-8010/tcp`. `from === to` for a single port. */
export interface PortSpec {
  from: number;
  to: number;
  protocol: Protocol;
  /** The text as written in the file, for messages and plan output. */
  raw: string;
}

// ---------- account.yaml ----------

export type OneUptimeMode = "observe" | "apply";

export interface AccountConfig {
  cloudflare: {
    account_id: string;
    /** Access team domain, e.g. https://example.cloudflareaccess.com (no trailing slash). */
    team_domain: string;
    /** Zones whose names droplet names (and site hostnames) live under. Lowercase. */
    zones: string[];
    /** Tunnel UUID per DigitalOcean region slug. A droplet in a region with no tunnel gets no Cloudflare side. */
    tunnels: Record<string, string>;
    /** UUID of the reusable Access policy "staff" (web apps, staff tunnel routes). */
    staff_policy_id: string;
    /**
     * Zones whose logins people reach over WARP: each such address is put on the WARP include list, and a browser's CORS
     * preflight gets past its login. Absent: no address is, and the tool leaves both alone.
     */
    warp_zones?: string[];
    /** Zones that keep the login page. On any other, staff get in by their device on WARP instead. Absent: every zone keeps it. */
    login_zones?: string[];
    /** Every Access service token the files may name (`token:<name>` in a who-list), by name -> token UUID. */
    service_tokens: Record<string, string>;
    /**
     * Delete guard rails: the Worker's MAX_DELETES / MAX_DELETE_FRACTION, and the per-tunnel route
     * limits of decision 37 (the managed tunnels are authoritative).
     */
    guards: { max_deletes: number; max_delete_fraction: number; max_tunnel_deletes: number; allow_emptying_tunnels: boolean; max_worker_deletes: number };
    /** One staff-only Access app in front of every Worker preview in the account. Default false. */
    protect_worker_previews: boolean;
  };
  digitalocean: {
    /** Region a new droplet of each environment is created in (decision 10: prod -> nyc1, else blr1). */
    regions: Record<EnvName, string>;
  };
  /**
   * The OneUptime project that holds the people and on-call policies monitoring pages through
   * (decision 22).
   */
  oneuptime?: {
    /** Base URL of the OneUptime instance (behind Access; reached with the ONEUP_ACCESS_* service token). */
    url: string;
    project_id: string;
    /** observe: read and show the plan, write nothing, invite no one. apply: write. */
    mode: OneUptimeMode;
    /** The hand-made team new owners are invited to (Viewers, decision 23). */
    team_id: string;
  };
  github: {
    /** The private data repo, "owner/name". */
    infra_repo: string;
    /** Branch that holds only the generated ssh config (decision 4). */
    ssh_config_branch: string;
    /** File name of the ssh config on that branch. */
    ssh_config_file: string;
    /** Branch that holds only snapshot.json, the DigitalOcean droplets written by apply and drift for the Infra UI (default "snapshot"). */
    snapshot_branch: string;
  };
  telegram?: {
    chat_id: string;
  };
  /** Fleet pin for the new opt-in monitoring path only. */
  monitoring?: AccountMonitoring;
  /** The only email domain allowed in who-lists and in groups (lowercase, e.g. example.com). */
  email_domain: string;
  /**
   * Groups a who-list (`ssh:`, `web.access`) may name: name -> emails (lowercase, in file order).
   * {} when the file has none. Never named `staff` or `everyone` (src/checks).
   */
  groups: Record<string, string[]>;
  /**
   * Addresses outside email_domain that web.access may name (never ssh: or owners:), lowercase, in file
   * order. [] when the file has none. Each is listed on purpose: an outside person is a reviewed change.
   */
  external_people: string[];
  /** Named outside address ranges web.access may list as ip:<name>: name -> normalised CIDRs, in file order. {} when the file has none. */
  ip_groups: Record<string, string[]>;
  ssh_config: {
    /** First comment line of the generated file, e.g. "Example Co droplets". Keeps org names out of this repo. */
    title: string;
    /** SSH user written into every Host block. */
    user: string;
  };
}

// ---------- profiles/<name>.yaml ----------

export interface ProfileFile {
  name: string;
  description?: string;
  /** DigitalOcean size slug, e.g. s-1vcpu-1gb. */
  size: string;
  /** DigitalOcean image slug, pinned, e.g. ubuntu-26-04-x64. */
  image: string;
  /** cloud-init file name, relative to profiles/. */
  user_data: string;
}

export interface Profile extends ProfileFile {
  /** Contents of the user_data file. */
  userDataText: string;
  source: string;
}

// ---------- droplets/<name>.yaml ----------

/**
 * One entry of a Who-list, parsed (core/values.ts parseWhoEntry):
 *  - group:    a key of account.yaml groups;
 *  - email:    an address in account.yaml email_domain (lowercase);
 *  - staff:    anyone with a staff login (the reusable "staff" Access policy);
 *  - everyone: no login at all (web only);
 *  - token:    a named Access service token (a key of account.cloudflare.service_tokens);
 *  - ip:       a fixed address range, normalised CIDR (web only);
 *  - ip-group: named address ranges (a key of account.yaml ip_groups), written ip:<name> (web only);
 *  - droplet:  a droplet caller (decision 39): another droplet file, by its public addresses (web only);
 *  - worker:   a site's staging Worker, with a service token of its own (workers/keys.ts; web only).
 */
export type WhoEntry =
  | { kind: "group"; name: string }
  | { kind: "email"; email: string }
  | { kind: "staff" }
  | { kind: "everyone" }
  | { kind: "token"; name: string }
  | { kind: "ip"; cidr: string }
  | { kind: "ip-group"; name: string }
  | { kind: "droplet"; name: string }
  | { kind: "worker"; name: string };

/** One web.access rule: a path and who may reach everything under it. */
export interface AccessRule {
  /** As written ("/" or e.g. "/admin"); Access app names embed it. */
  path: string;
  /** The who-list as written (at least one entry). */
  who: string[];
}

export interface WebSpec {
  /** e.g. "http://{ip}:80". Default (applied in desired): https://{ip}:443 with noTLSVerify. */
  origin?: string;
  /** Extra one-level hostnames the droplet serves, besides its own name. */
  hostnames: string[];
  /** web.access in file order; "/" is always one of them (the loader requires it). */
  access: AccessRule[];
  /** Keep the login page on every zone: the backend needs to know who the person is. */
  login?: true;
}

export interface AllowDroplet {
  /** Name of another droplet file (the caller). */
  from: string;
  ports: PortSpec[];
  note?: string;
}

/**
 * One allow.tunnel who entry (decision 38), parsed (core/values.ts parseWho):
 *  - service-token: a named Access service token (a key of account service_tokens); it comes in
 *    through the entry's route: hostname;
 *  - staff, group, email: people, who come in over WARP (a Gateway network rule), straight to the
 *    droplet's private address and port. everyone and ip: are refused (ip: is allow.ip).
 */
export type Who =
  | { kind: "staff" }
  | { kind: "service-token"; name: string }
  | { kind: "group"; name: string }
  | { kind: "email"; email: string };

export interface AllowTunnel {
  /**
   * Hostname of the tunnel route (one level under an account zone), for the service tokens in who.
   * Required when who has a service token; refused when it has none (the loader and the schema).
   */
  route?: string;
  port: PortSpec;
  who: Who[];
  note?: string;
}

export interface AllowIp {
  /** Normalised CIDR (a bare address becomes /32 or /128). */
  from: string;
  ports: PortSpec[];
  note?: string;
}

export interface AllowSpec {
  droplet: AllowDroplet[];
  tunnel: AllowTunnel[];
  ip: AllowIp[];
}

export type SwarmRole = "manager" | "worker";
export interface SwarmSpec {
  cluster: string;
  role: SwarmRole;
  /** The overlay network is encrypted (adds ESP, IP protocol 50, between members). Members must agree. */
  encrypted_overlay: boolean;
}

export interface DropletFile {
  /** The Droplet name: a lowercase domain, equal to the file name without .yaml. */
  name: string;
  description?: string;
  /** The GitHub repo of what the droplet runs: https://github.com/<owner>/<repo>. */
  repo: string;
  /** Droplet profile. Set only for droplets the tool creates; adopted existing droplets have none. */
  profile?: string;
  env: EnvName;
  /**
   * The plan shows this droplet's changes, but apply skips them (e.g. a droplet that needs an
   * owner's go-ahead), except its SSH access: the ssh-access tag on its existing Cloudflare target
   * and the people on its existing ssh- app (engine.ts freezeOps, PlanOp.appliesWhenFrozen).
   */
  frozen: boolean;
  /**
   * SSH access list, a Who-list as written (at least one entry): groups, emails, `staff` and
   * `token:<name>` (a machine caller such as CI: it may reach sshd through the droplet's ssh- route,
   * and still logs in with its own key). Who may SSH into this droplet, always as ubuntu.
   */
  ssh: string[];
  /**
   * Who is paged for the droplet's opted-in monitoring service (decision 26), as written: groups
   * and emails (desired.ts expands them). Required on a service's root (monitoring/resolve.ts).
   */
  owners?: string[];
  web?: WebSpec;
  /** Raw opt-in monitoring settings. Independent of `profile`. */
  monitoring?: MonitoringInput;
  allow: AllowSpec;
  swarm?: SwarmSpec;
  /**
   * A DigitalOcean region slug, e.g. nyc1: this droplet is the Cloudflare tunnel connector for that
   * region. Absent on most droplets. Not allow.tunnel (routes to this droplet).
   */
  tunnel?: string;
}

// ---------- workers/<name>.yaml ----------

/** One block of a Worker file's access: a host pattern (a hostname, *.suffix or *) and its path rules. */
export interface WorkerAccessBlock {
  pattern: string;
  rules: AccessRule[];
}

export interface WorkerStaging {
  /** Service tokens (keys of cloudflare.service_tokens) let in besides the devices on our WARP. */
  tokens: string[];
  /** Paths under /.well-known/ open to everyone. */
  public_paths: string[];
}

export interface WorkerFile {
  /** The Worker's name in Cloudflare, equal to the file name without .yaml. */
  name: string;
  description?: string;
  /** The GitHub repo the Worker's code is deployed from: https://github.com/<owner>/<repo>. */
  repo: string;
  /** Groups and emails, as written. Paged once the Worker opts in to monitoring. */
  owners: string[];
  /**
   * The site's main address. It implies the other of www and bare, and a staging Worker. Absent in an
   * old file. Read a file's names through workers/names.ts, which knows both forms.
   */
  hostname?: string;
  /** Other names served as they are: no www, no redirect, no staging. [] unless the file has `hostname`. */
  proxies: string[];
  /** Exceptions to who reaches staging. Only beside `hostname`. */
  staging?: WorkerStaging;
  /** The old form of hostname and proxies: every custom domain to attach. [] in a file with `hostname`, or with none. */
  hostnames: string[];
  /** The old hostnames that may also serve the Worker's previews, one label under them. */
  previews?: string[];
  /** In file order; [] when the file has no access (it must have one when it has hostnames). */
  access: WorkerAccessBlock[];
  /** The login on `hostname` is also an OAuth sign-in for Claude (workers/claude-connector.ts). */
  claude_connector?: true;
  /** The plan shows this Worker's changes, but apply skips them. */
  frozen: boolean;
  /** Raw opt-in monitoring settings. The schema refuses what describes a server: workloads, service, agent, diagnostics. */
  monitoring?: MonitoringInput;
}

/** Where a value came from, for messages. `path` is a dotted path such as web.access["/admin"][0]. */
export interface SourceRef {
  file: string; // relative to the infra checkout, e.g. droplets/app.example.com.yaml
  path?: string;
  line?: number;
}

export interface DropletEntry {
  file: DropletFile;
  source: string;
}

export interface WorkerEntry {
  file: WorkerFile;
  source: string;
}

/** The whole checkout. Droplets and Workers are sorted by name. */
export interface InfraConfig {
  account: AccountConfig;
  profiles: Record<string, Profile>;
  monitoringProfiles: Record<string, MonitoringProfile>;
  agentReleases: Record<string, ReleaseManifest>;
  droplets: DropletEntry[];
  workers: WorkerEntry[];
}
