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
   * The OneUptime project the monitors live in (decision 22). Its presence also turns two checks
   * from warnings into errors: a droplet with a monitor and no owners, and a monitored path that
   * needs a login (src/checks).
   */
  oneuptime?: {
    /** Base URL of the OneUptime instance (behind Access; reached with the ONEUP_ACCESS_* service token). */
    url: string;
    project_id: string;
    /** observe: read and show the plan, write nothing, invite no one. apply: write. */
    mode: OneUptimeMode;
    /** The hand-made team new owners are invited to (Viewers, decision 23). */
    team_id: string;
    /** Installed probes: DigitalOcean region slug -> probe id ({} when the file lists none). */
    probes: Record<string, string>;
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
 *  - droplet:  a droplet caller (decision 39): another droplet file, by its public addresses (web only).
 */
export type WhoEntry =
  | { kind: "group"; name: string }
  | { kind: "email"; email: string }
  | { kind: "staff" }
  | { kind: "everyone" }
  | { kind: "token"; name: string }
  | { kind: "ip"; cidr: string }
  | { kind: "droplet"; name: string };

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
  /** Default "/healthcheck/" when web.access opens /healthcheck/ to everyone, else "/". */
  health_path?: string;
  health_accept_app_404: boolean;
}

export interface MonitorSpec {
  type: "http";
  /** One of the site hostnames (droplet name or web.hostnames). */
  hostname: string;
  /** Default web.health_path (after defaults). */
  path?: string;
  /** Default web.health_accept_app_404. */
  accept_app_404?: boolean;
}

/**
 * `health:` (decision 25): a check of a droplet without web, on its private IP through the probe of
 * its region. http: an HTTP GET of <port><path>; tcp: a TCP connect to <port>.
 */
export type HealthSpec =
  | { type: "http"; port: number; path: string; /** As written, e.g. 8080/healthz. */ raw: string }
  | { type: "tcp"; port: number; raw: string };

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
  /** Droplet profile. Set only for droplets the tool creates; adopted existing droplets have none. */
  profile?: string;
  env?: EnvName;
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
   * Who is alerted when the droplet's monitors fail (decision 26), as written: groups and emails
   * (desired.ts expands them). Required whenever the droplet gets a monitor (src/checks).
   */
  owners?: string[];
  web?: WebSpec;
  /** undefined: default site monitors (the droplet's own name and each web.hostnames entry, when web is set). [] : none. */
  monitors?: MonitorSpec[];
  /** Raw opt-in monitoring settings. Independent of `profile`, `monitors` and `health`. */
  monitoring?: MonitoringInput;
  /** A droplet without web gets a monitor only from this. Not allowed together with web (the loader). */
  health?: HealthSpec;
  allow: AllowSpec;
  swarm?: SwarmSpec;
  /**
   * `firewall: enforce` opts the droplet in to an enforced DigitalOcean firewall; the droplet is
   * found by its name (not an id in the file). Present only when the file opts in; absent means no
   * change in behaviour. The schema refuses any other value.
   */
  firewall?: "enforce";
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

export interface WorkerFile {
  /** The Worker's name in Cloudflare, equal to the file name without .yaml. */
  name: string;
  description?: string;
  /** Groups and emails, as written. */
  owners: string[];
  /** Custom domains to attach; [] when the file has none. */
  hostnames: string[];
  /** In file order; [] when the file has no access (it must have one when it has hostnames). */
  access: WorkerAccessBlock[];
  /** The plan shows this Worker's changes, but apply skips them. */
  frozen: boolean;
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
