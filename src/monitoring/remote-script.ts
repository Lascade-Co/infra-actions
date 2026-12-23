// Node-only, apply-only. The one script that runs on a node for every fixed agent operation,
// bundled here and reviewed with this repository. The SSH command line is a constant bootstrap
// that reads exactly this many bytes from stdin, checks their SHA-256 and runs them as root with
// the operation name as the only argument. Nothing the caller supplies becomes code or a path.
import { createHash } from "node:crypto";
import { REMOTE_OPERATIONS, type RemoteOperation } from "./installer.js";
import { AGENT_UNIT, HELPER_UNIT } from "./units.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Local readiness wait on the node, below the controller's 150 s heartbeat deadline. */
export const REMOTE_READY_SECONDS = 120;
/** Limits on each stdin part, enforced by the controller and again on the node. */
export const MAX_HEADER_BYTES = 1024;
export const MAX_CONFIG_BYTES = 64 * 1024;
export const MAX_CREDENTIALS_BYTES = 4096;
export const MIN_BINARY_BYTES = 64;
export const MAX_BINARY_BYTES = 128 * 1024 * 1024;
/** How long the node waits for the binary to arrive on stdin. */
export const BINARY_SECONDS = 240;
/** Login user for the deployment key: root, or a user with passwordless `sudo -n`. */
export const SSH_USER = /^[a-z_][a-z0-9_-]{0,31}$/;

/*
 * Protocol (fd 3, one line each): IAR-BEGIN first; then optionally
 * `IAR-STATE <version> <configHash> <bootId>` (the unit is active and a fresh ready.json matches),
 * `IAR-PREVIOUS <version> <configHash>` (the pair kept for rollback), and at most one proof:
 * `IAR-SWITCH <epoch-ms> <version> <configHash> <bootId>` for a deployment switch,
 * `IAR-INSTALLED <sha256> <version> <configHash> <bootId>` for status, or `IAR-UNCHANGED` for a no-op.
 * Then exactly one
 * `IAR-RESULT ok|absent|disabled|not-owned|unverified|not-ready|timeout|failed|removing|
 * retention-pending|initializing`. Nothing else is
 * printed there; tool output goes to stderr, which the controller only uses to recognise SSH
 * host-key failures and never reports.
 */
export const REMOTE_SCRIPT = String.raw`#!/bin/sh
# infra-agent node installer, bundled with infra-actions (src/monitoring/remote-script.ts) and
# reviewed with it. The SSH bootstrap runs this exact text, checked by length and SHA-256, as root.
#
# $1 is one fixed operation: install, upgrade, reload, rollback, status or remove. Typed data
# arrives on stdin: a 4-digit header length, key=value header lines, then config.yaml,
# credentials.env and the agent binary, each exactly as long as the header says. Paths, units
# and limits are constants; only validated versions, digests, sizes and the helper flag come from
# the controller. Nothing here runs Docker, touches Swarm or deletes a path it does not own.
set -eu
set -f
umask 077
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
exec 3>&1 1>&2

ROOT=/opt/infra-agent
VERSIONS=/opt/infra-agent/versions
ETC=/etc/infra-agent
DATA=/var/lib/infra-agent
INST=/var/lib/infra-agent/installer
STATE=/var/lib/infra-agent/installer/state
KEEP=/var/lib/infra-agent/installer/previous
UNITS=/etc/systemd/system
MAIN=infra-agent.service
HELPER=infra-agent-docker-events.service
HELPER_DATA=/var/lib/infra-agent-docker-events
READY=/run/infra-agent/ready.json
LOCK=/run/infra-agent-installer.lock
AGENT_USER=infra-agent
OWNER=infra-actions
MAIN_UNIT_SHA=${digest(AGENT_UNIT)}
HELPER_UNIT_SHA=${digest(HELPER_UNIT)}
VERSION_RE='(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)'
HEX_RE='[0-9a-f]{64}'
SIZE_RE='0|[1-9][0-9]{0,9}'
READ_SECS=60
BINARY_SECS=${BINARY_SECONDS}
VALIDATE_SECS=30
READY_SECS=${REMOTE_READY_SECONDS}
FRESH_SECS=180
MAX_HEADER=${MAX_HEADER_BYTES}
MAX_CONFIG=${MAX_CONFIG_BYTES}
MAX_CREDENTIALS=${MAX_CREDENTIALS_BYTES}
MIN_BINARY=${MIN_BINARY_BYTES}
MAX_BINARY=${MAX_BINARY_BYTES}

OP=
WORK=
STAGE=
KEEP_STAGED=0
BAD=0
SWITCHED=0
SWITCH_MS=
R_BOOT=
OWNED=
SEEN=

emit() { printf '%s\n' "$*" >&3 2>/dev/null || true; }
finish() {
	emit "IAR-RESULT $1"
	exit 0
}
# shellcheck disable=SC2329 # run by the EXIT trap
cleanup() {
	if [ "$KEEP_STAGED" = 1 ]; then rm -rf -- "$KEEP.new"; fi
	if [ -n "$STAGE" ]; then rm -rf -- "$STAGE"; fi
	if [ -n "$WORK" ]; then rm -rf -- "$WORK"; fi
}
matches() { printf '%s\n' "$2" | grep -Eqx -- "$1"; }
digest() { if [ -f "$1" ] && [ ! -L "$1" ]; then sha256sum <"$1" | cut -d' ' -f1; fi; }
present() { [ -e "$1" ] || [ -L "$1" ]; }

agent_unit() {
	cat <<'IAR_AGENT_UNIT'
${AGENT_UNIT}IAR_AGENT_UNIT
}

helper_unit() {
	cat <<'IAR_HELPER_UNIT'
${HELPER_UNIT}IAR_HELPER_UNIT
}

# ---------- installer state: ownership record and the pair kept for rollback ----------

get() { if [ -f "$STATE" ] && [ ! -L "$STATE" ]; then sed -n "s/^$1=//p" "$STATE" | head -n 1; fi; }

load_state() {
	S_OWNER=$(get owner)
	S_INSTALLED=$(get installed)
	S_RESTORED=$(get restored)
	S_VERSION=$(get version)
	S_CONFIG=$(get config)
	S_SHA=$(get sha256)
	S_HELPER=$(get helper)
	S_CONFIG_SHA=$(get config_sha)
	S_CRED_SHA=$(get credentials_sha)
	S_MAIN_UNIT=$(get main_unit)
	S_HELPER_UNIT=$(get helper_unit)
	P_VERSION=$(get previous_version)
	P_CONFIG=$(get previous_config)
	P_SHA=$(get previous_sha256)
	P_HELPER=$(get previous_helper)
	N_INSTALLED=$S_INSTALLED N_RESTORED=$S_RESTORED N_VERSION=$S_VERSION N_CONFIG=$S_CONFIG N_SHA=$S_SHA N_HELPER=$S_HELPER
	N_CONFIG_SHA=$S_CONFIG_SHA N_CRED_SHA=$S_CRED_SHA N_MAIN_UNIT=$S_MAIN_UNIT N_HELPER_UNIT=$S_HELPER_UNIT
}

tombstone_values() {
	N_INSTALLED=0 N_RESTORED=0 N_VERSION='' N_CONFIG='' N_SHA='' N_HELPER=''
	N_CONFIG_SHA='' N_CRED_SHA='' N_MAIN_UNIT='' N_HELPER_UNIT=''
	P_VERSION='' P_CONFIG='' P_SHA='' P_HELPER=''
}

set_current() { # version config sha256 helper
	N_INSTALLED=1 N_VERSION=$1 N_CONFIG=$2 N_SHA=$3 N_HELPER=$4
	N_CONFIG_SHA=$(digest "$ETC/config.yaml")
	N_CRED_SHA=$(digest "$ETC/credentials.env")
	N_MAIN_UNIT=$(digest "$UNITS/$MAIN")
	N_HELPER_UNIT=$(digest "$UNITS/$HELPER")
}

save_state() {
	if [ ! -d "$DATA" ]; then install -d -m 0755 -o root -g root -- "$DATA" || return 1; fi
	install -d -m 0700 -o root -g root -- "$INST" || return 1
	{
		printf 'owner=%s\ninstalled=%s\nrestored=%s\n' "$OWNER" "$N_INSTALLED" "$N_RESTORED"
		printf 'version=%s\nconfig=%s\nsha256=%s\nhelper=%s\n' "$N_VERSION" "$N_CONFIG" "$N_SHA" "$N_HELPER"
		printf 'config_sha=%s\ncredentials_sha=%s\n' "$N_CONFIG_SHA" "$N_CRED_SHA"
		printf 'main_unit=%s\nhelper_unit=%s\n' "$N_MAIN_UNIT" "$N_HELPER_UNIT"
		printf 'previous_version=%s\nprevious_config=%s\n' "$P_VERSION" "$P_CONFIG"
		printf 'previous_sha256=%s\nprevious_helper=%s\n' "$P_SHA" "$P_HELPER"
	} >"$INST/state.new" || return 1
	mv -f -- "$INST/state.new" "$STATE"
}

# Every installed file still has the bytes this tool recorded: a human edit makes it not ours.
intact() {
	{ matches "$VERSION_RE" "$S_VERSION" && matches "$HEX_RE" "$S_CONFIG" && matches "$HEX_RE" "$S_SHA"; } || return 1
	for value in "$S_CONFIG_SHA" "$S_CRED_SHA" "$S_MAIN_UNIT"; do matches "$HEX_RE" "$value" || return 1; done
	[ "$(readlink -- "$ROOT/current" || true)" = "versions/$S_VERSION" ] || return 1
	[ "$(digest "$VERSIONS/$S_VERSION/infra-agent")" = "$S_SHA" ] || return 1
	[ "$(digest "$UNITS/$MAIN")" = "$S_MAIN_UNIT" ] || return 1
	case $S_HELPER in
	1) { matches "$HEX_RE" "$S_HELPER_UNIT" && [ "$(digest "$UNITS/$HELPER")" = "$S_HELPER_UNIT" ]; } || return 1 ;;
	0) if present "$UNITS/$HELPER"; then return 1; fi ;;
	*) return 1 ;;
	esac
	[ "$(digest "$ETC/config.yaml")" = "$S_CONFIG_SHA" ] && [ "$(digest "$ETC/credentials.env")" = "$S_CRED_SHA" ]
}

any_owned_path() {
	for path in "$ROOT" "$ETC" "$DATA" "$UNITS/$MAIN" "$UNITS/$HELPER" "$HELPER_DATA"; do
		if present "$path"; then return 0; fi
	done
	getent passwd "$AGENT_USER" >/dev/null 2>&1 || getent group "$AGENT_USER" >/dev/null 2>&1
}

# none: nothing of ours or anyone's; tombstone: our removed install; managed: our intact
# install; foreign: anything else, including a state record that cannot be read. Foreign is
# never changed or deleted.
classify() {
	# Unit overrides change the effective service even if the recorded unit files
	# are byte-identical. Never assert ownership or act on an overridden unit.
	if ! no_deploy_dropins; then OWNED=foreign; return 0; fi
	load_state
	if ! present "$STATE"; then
		if any_owned_path; then OWNED=foreign; else OWNED=none; fi
		return 0
	fi
	if [ -L "$STATE" ] || [ ! -f "$STATE" ] || [ ! -r "$STATE" ] || [ "$S_OWNER" != "$OWNER" ]; then
		OWNED=foreign
		return 0
	fi
	case $S_INSTALLED in
	0)
		OWNED=tombstone
		for path in "$ROOT/current" "$UNITS/$MAIN" "$UNITS/$HELPER" "$ETC/config.yaml" "$ETC/credentials.env"; do
			if present "$path"; then OWNED=foreign; fi
		done
		;;
	1) if intact; then OWNED=managed; else OWNED=foreign; fi ;;
	removing) if remnants_intact; then OWNED=removing; else OWNED=foreign; fi ;;
	*) OWNED=foreign ;;
	esac
}

remnant() { # path recorded-digest: an absent file is fine; a present one must be the recorded bytes
	if present "$1"; then [ -n "$2" ] && [ "$(digest "$1")" = "$2" ]; fi
}

# An interrupted removal: whatever is still there must be exactly what this tool installed.
remnants_intact() {
	matches "$VERSION_RE" "$S_VERSION" || return 1
	{ remnant "$ETC/config.yaml" "$S_CONFIG_SHA" && remnant "$ETC/credentials.env" "$S_CRED_SHA" &&
		remnant "$UNITS/$MAIN" "$S_MAIN_UNIT" && remnant "$UNITS/$HELPER" "$S_HELPER_UNIT"; } || return 1
	# The link is removed before the binary, so a remaining link needs its exact binary.
	if present "$ROOT/current"; then
		[ "$(readlink -- "$ROOT/current" || true)" = "versions/$S_VERSION" ] && [ "$(digest "$VERSIONS/$S_VERSION/infra-agent")" = "$S_SHA" ]
	fi
}

# Recordings and agent state are kept until a retention policy exists. Any file left there keeps
# the cleanup pending for a person. Empty directories (systemd creates them) do not.
retained_data() {
	[ -d "$DATA" ] && [ ! -L "$DATA" ] &&
		[ -n "$(find "$DATA" -mindepth 1 ! -path "$INST" ! -path "$INST/*" ! -type d -print 2>/dev/null | head -n 1)" ]
}

has_previous() {
	{ matches "$VERSION_RE" "$P_VERSION" && matches "$HEX_RE" "$P_CONFIG" && matches "$HEX_RE" "$P_SHA"; } || return 1
	case $P_HELPER in 0 | 1) ;; *) return 1 ;; esac
	[ "$(cat -- "$KEEP/identity" 2>/dev/null || true)" = "$P_VERSION $P_CONFIG" ] || return 1
	[ -n "$(digest "$KEEP/config.yaml")" ] && [ -n "$(digest "$KEEP/credentials.env")" ] &&
		[ "$(digest "$VERSIONS/$P_VERSION/infra-agent")" = "$P_SHA" ]
}

stage_recovery_pair() {
	KEEP_STAGED=1
	rm -rf -- "$KEEP.new" &&
		mkdir -m 0700 -- "$KEEP.new" &&
		cp -p -- "$ETC/config.yaml" "$KEEP.new/config.yaml" &&
		cp -p -- "$ETC/credentials.env" "$KEEP.new/credentials.env" &&
		printf '%s %s\n' "$S_VERSION" "$S_CONFIG" >"$KEEP.new/identity"
}

prune() { # keep the current and previous versions only; never names this tool did not write
	if [ ! -d "$VERSIONS" ] || [ -L "$VERSIONS" ]; then return 0; fi
	# shellcheck disable=SC2045 # names are validated before use
	for name in $(ls -A -- "$VERSIONS"); do
		if matches "$VERSION_RE" "$name" && [ "$name" != "$N_VERSION" ] && [ "$name" != "$P_VERSION" ]; then
			# shellcheck disable=SC2115 # VERSIONS is a constant and name a matched version
			rm -rf -- "$VERSIONS/$name" || true
		fi
	done
}

# ---------- readiness ----------

ready_line() { # "<at> <version> <configHash> <bootId>" from a well-formed ready.json
	# The agent owns its RuntimeDirectory. Check and open only after dropping privilege;
	# bound both time and bytes even if the path is swapped after the regular-file check.
	# shellcheck disable=SC2016 # Only the unprivileged shell should expand $1 or run stat.
	body=$(timeout -k 2 5 env -i PATH="$PATH" LC_ALL=C setpriv --reuid="$AGENT_USER" --regid="$AGENT_USER" --clear-groups --no-new-privs -- /bin/sh -c '[ ! -L "$1" ] && [ -f "$1" ] && [ "$(stat -c %s -- "$1")" -le 4096 ] && exec head -c 4096 -- "$1"' sh "$READY" </dev/null 3>&- 9>&- 2>/dev/null) || return 0
	printf '%s\n' "$body" | sed -n 's/^{"v":1,"id":"[^"]*","service":"[^"]*","node":"[^"]*","at":\([0-9]\{1,15\}\),"kind":"heartbeat","payload":{"version":"\([0-9.]\{5,32\}\)","configHash":"\([0-9a-f]\{64\}\)","bootId":"\([A-Za-z0-9][A-Za-z0-9._:-]\{0,127\}\)",.*}}$/\1 \2 \3 \4/p' | head -n 1
}

check_ready() { # version config since-seconds old-boot helper [switch-ms]
	min_ms=0
	if [ "$#" -ge 6 ]; then min_ms=$6; fi
	timeout -k 1 2 systemctl is-active --quiet "$MAIN" || return 1
	if [ "$5" = 1 ]; then timeout -k 1 2 systemctl is-active --quiet "$HELPER" || return 1; fi
	line=$(ready_line)
	[ -n "$line" ] || return 1
	want_version=$1 want_config=$2 since=$3 old_boot=$4
	# shellcheck disable=SC2086 # split the four validated fields
	set -- $line
	{ [ "$#" -eq 4 ] && [ "$2" = "$want_version" ] && [ "$3" = "$want_config" ] && [ "$4" != "$old_boot" ]; } || return 1
	earliest=$((since * 1000))
	latest=$(($(date +%s) + 60))
	latest=$((latest * 1000))
	{ [ "$1" -ge "$earliest" ] && [ "$1" -ge "$min_ms" ] && [ "$1" -le "$latest" ]; } || return 1
	R_BOOT=$4
}

restart_count() {
	count=$(timeout -k 1 2 systemctl show -p NRestarts --value "$1") || return 1
	matches "$SIZE_RE" "$count" || return 1
	printf '%s\n' "$count"
}

main_pid() {
	pid=$(timeout -k 1 2 systemctl show -p MainPID --value "$MAIN") || return 1
	matches '[1-9][0-9]{0,9}' "$pid" || return 1
	printf '%s\n' "$pid"
}

running_sha() { # stable MainPID from the readiness sample
	[ -n "$1" ] && [ "$(main_pid)" = "$1" ] || return 1
	# Hash the kernel's executable file, not the path recorded by systemd or the installer.
	# Open the proc link inside the timeout so a failed read never blocks the installer.
	result=$(timeout -k 1 5 sha256sum -- "/proc/$1/exe") || return 1
	exe_sha=$(printf '%s\n' "$result" | cut -d' ' -f1)
	matches "$HEX_RE" "$exe_sha" && [ "$(main_pid)" = "$1" ] || return 1
	printf '%s\n' "$exe_sha"
}

wait_ready() { # version config since-seconds old-boot helper [switch-ms]
	# A heartbeat is written on start. Wait longer than both reviewed units' RestartSec=15s
	# and reject on the first instability rather than sampling a later restart as success.
	deadline=$(($3 + READY_SECS))
	while [ "$(($(date +%s) + 16))" -le "$deadline" ]; do
		if [ "$#" -ge 6 ]; then R_PID=$(main_pid || true); fi
		if check_ready "$@"; then
			if [ "$#" -ge 6 ]; then [ -n "$R_PID" ] || return 1; fi
			first_boot=$R_BOOT
			main_count=$(restart_count "$MAIN") || return 1
			if [ "$5" = 1 ]; then helper_count=$(restart_count "$HELPER") || return 1; fi
			[ "$(($(date +%s) + 16))" -le "$deadline" ] || return 1
			sleep 16 || return 1
			check_ready "$@" || return 1
			[ "$first_boot" = "$R_BOOT" ] && [ "$main_count" = "$(restart_count "$MAIN")" ] || return 1
			if [ "$5" = 1 ]; then [ "$helper_count" = "$(restart_count "$HELPER")" ] || return 1; fi
			[ "$(date +%s)" -le "$deadline" ] || return 1
			return 0
		fi
		sleep 2 || return 1
	done
	return 1
}

report_ok() { # optional proof, computed under the installer lock
	emit "IAR-STATE $N_VERSION $N_CONFIG $R_BOOT"
	case $* in
	switched) emit "IAR-SWITCH $SWITCH_MS $N_VERSION $N_CONFIG $R_BOOT" ;;
	installed) emit "IAR-INSTALLED $INSTALLED_SHA $N_VERSION $N_CONFIG $R_BOOT" ;;
	unchanged) emit IAR-UNCHANGED ;;
	esac
	if has_previous; then emit "IAR-PREVIOUS $P_VERSION $P_CONFIG"; fi
	finish ok
}

# ---------- stdin ----------

read_exact() { # bytes file seconds
	: >"$2"
	if [ "$1" -gt 0 ]; then timeout "$3" head -c "$1" >"$2" || return 1; fi
	[ "$(($(wc -c <"$2")))" -eq "$1" ]
}

read_header() {
	read_exact 4 "$WORK/length" "$READ_SECS" || finish failed
	n=$(cat -- "$WORK/length")
	matches '[0-9]{4}' "$n" || finish failed
	n=$((1$n - 10000))
	{ [ "$n" -ge 1 ] && [ "$n" -le "$MAX_HEADER" ]; } || finish failed
	read_exact "$n" "$WORK/header" "$READ_SECS" || finish failed
	if grep -q '[^ -~]' "$WORK/header"; then finish failed; fi
	H_OP='' H_VERSION='' H_ARCH='' H_SHA='' H_BASELINE='' H_CONFIG='' H_CONFIG_BYTES='' H_CRED_BYTES='' H_BIN_BYTES='' H_HELPER='' SEEN=''
	while IFS= read -r line; do
		key=$(printf '%s\n' "$line" | cut -d= -f1)
		value=$(printf '%s\n' "$line" | cut -d= -f2-)
		[ "$key=$value" = "$line" ] || finish failed
		case " $SEEN " in *" $key "*) finish failed ;; esac
		SEEN="$SEEN $key"
		case $key in
		op) H_OP=$value ;;
		version) H_VERSION=$value ;;
		arch) H_ARCH=$value ;;
		sha256) H_SHA=$value ;;
		baseline_config) H_BASELINE=$value ;;
		config) H_CONFIG=$value ;;
		config_bytes) H_CONFIG_BYTES=$value ;;
		credentials_bytes) H_CRED_BYTES=$value ;;
		binary_bytes) H_BIN_BYTES=$value ;;
		helper) H_HELPER=$value ;;
		*) finish failed ;;
		esac
	done <"$WORK/header"
	[ "$H_OP" = "$OP" ] || finish failed
}

expect_fields() { # exactly these header keys
	for key in op version arch sha256 baseline_config config config_bytes credentials_bytes binary_bytes helper; do
		wanted=0
		for field in "$@"; do if [ "$field" = "$key" ]; then wanted=1; fi; done
		got=0
		case " $SEEN " in *" $key "*) got=1 ;; esac
		[ "$wanted" = "$got" ] || finish failed
	done
}

check_release_fields() {
	{ matches "$VERSION_RE" "$H_VERSION" && [ "$(($(printf '%s' "$H_VERSION" | wc -c)))" -le 32 ]; } || finish failed
	matches "$HEX_RE" "$H_CONFIG" || finish failed
	{ matches "$SIZE_RE" "$H_CONFIG_BYTES" && [ "$H_CONFIG_BYTES" -ge 2 ] && [ "$H_CONFIG_BYTES" -le "$MAX_CONFIG" ]; } || finish failed
	{ matches "$SIZE_RE" "$H_CRED_BYTES" && [ "$H_CRED_BYTES" -le "$MAX_CREDENTIALS" ]; } || finish failed
	case $H_HELPER in 0 | 1) ;; *) finish failed ;; esac
}

check_arch() {
	case $(uname -m) in
	x86_64 | amd64) host_arch=linux-amd64 ;;
	aarch64 | arm64) host_arch=linux-arm64 ;;
	*) host_arch=unsupported ;;
	esac
	[ "$H_ARCH" = "$host_arch" ] || finish unverified
}

# ---------- switching ----------

ensure_user() {
	if ! getent group "$AGENT_USER" >/dev/null 2>&1; then groupadd --system "$AGENT_USER" || return 1; fi
	if ! getent passwd "$AGENT_USER" >/dev/null 2>&1; then
		useradd --system --gid "$AGENT_USER" --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$AGENT_USER" || return 1
	fi
}

as_agent() { # the unprivileged agent user, empty environment, bounded time
	timeout -k 5 "$VALIDATE_SECS" env -i PATH=/usr/bin:/bin setpriv --reuid="$AGENT_USER" --regid="$AGENT_USER" --clear-groups --no-new-privs -- "$@" </dev/null 3>&- 9>&-
}

stage_file() { cp -- "$1" "$2" && chown "root:$AGENT_USER" -- "$2" && chmod 0640 -- "$2"; }

place() { # a regular root:infra-agent 0640 file, replaced by rename(2)
	rm -f -- "$2.new" && stage_file "$1" "$2.new" && mv -f -- "$2.new" "$2"
}

write_units() { # helper
	{ agent_unit >"$UNITS/.$MAIN.new" && chmod 0644 -- "$UNITS/.$MAIN.new" && mv -f -- "$UNITS/.$MAIN.new" "$UNITS/$MAIN"; } || return 1
	[ "$(digest "$UNITS/$MAIN")" = "$MAIN_UNIT_SHA" ] || return 1
	if [ "$1" = 1 ]; then
		{ helper_unit >"$UNITS/.$HELPER.new" && chmod 0644 -- "$UNITS/.$HELPER.new" && mv -f -- "$UNITS/.$HELPER.new" "$UNITS/$HELPER"; } || return 1
		[ "$(digest "$UNITS/$HELPER")" = "$HELPER_UNIT_SHA" ] || return 1
	elif present "$UNITS/$HELPER"; then
		systemctl disable --now "$HELPER" >/dev/null 2>&1 || true
		rm -f -- "$UNITS/$HELPER" || return 1
	fi
	systemctl daemon-reload || return 1
	# A failed candidate can exhaust StartLimitBurst. Reset only the units in this pair
	# before enabling/restarting, including when switching back to the previous version.
	systemctl reset-failed "$MAIN" >/dev/null 2>&1 || true
	if [ "$1" = 1 ]; then systemctl reset-failed "$HELPER" >/dev/null 2>&1 || true; fi
	systemctl enable "$MAIN" >/dev/null 2>&1 || return 1
	if [ "$1" = 1 ]; then systemctl enable "$HELPER" >/dev/null 2>&1 || return 1; fi
}

# The owned units are stopped while binary and config change together, so the agent only ever
# starts with one consistent pair. Hang-ups cannot interrupt this section.
switch_pair() { # version config credentials helper [capture-deploy-time]
	BAD=0
	trap '' HUP INT TERM PIPE
	systemctl stop "$MAIN" >/dev/null 2>&1 || true
	if present "$UNITS/$HELPER"; then systemctl stop "$HELPER" >/dev/null 2>&1 || true; fi
	place "$2" "$ETC/config.yaml" || BAD=1
	place "$3" "$ETC/credentials.env" || BAD=1
	if ln -sfn -- "versions/$1" "$ROOT/current.new" && mv -fT -- "$ROOT/current.new" "$ROOT/current"; then
		if [ "$#" -eq 5 ]; then
			# Timestamp the committed pair, before potentially slow unit reloads or restarts.
			if SWITCH_MS=$(date +%s%3N) && matches '[1-9][0-9]{3,14}' "$SWITCH_MS"; then
				SWITCHED=$((SWITCH_MS / 1000))
			else
				BAD=1
			fi
		fi
	else
		BAD=1
	fi
	write_units "$4" || BAD=1
	if [ "$#" -eq 4 ]; then SWITCHED=$(date +%s); fi
	if [ "$4" = 1 ]; then systemctl restart "$HELPER" || BAD=1; fi
	systemctl restart "$MAIN" || BAD=1
	trap 'exit 1' HUP INT TERM PIPE
}

restore_previous() { # back to the kept pair, then the same readiness check
	old_boot=$(ready_line | cut -d' ' -f4)
	switch_pair "$P_VERSION" "$KEEP/config.yaml" "$KEEP/credentials.env" "$P_HELPER"
	set_current "$P_VERSION" "$P_CONFIG" "$P_SHA" "$P_HELPER"
	P_VERSION='' P_CONFIG='' P_SHA='' P_HELPER=''
	N_RESTORED=1
	rm -rf -- "$KEEP" || BAD=1
	save_state || BAD=1
	[ "$BAD" = 0 ] && wait_ready "$N_VERSION" "$N_CONFIG" "$SWITCHED" "$old_boot" "$N_HELPER"
}

# Disable without a kept pair (a broken first installation): stop and disable only the owned
# units. Binaries, config, credentials, installer state and recordings stay where they are.
unit_inactive() {
	# Exit 3 also covers transitional states. Require the exact inactive result. Exit 4 is a unit systemd
	# does not know: the expected answer once its file is gone, and proof of nothing while the file is there.
	unit_rc=0
	unit_state=$(systemctl is-active "$1") || unit_rc=$?
	[ "$unit_state" = inactive ] || return 1
	case $unit_rc in
	3) ;;
	4) ! present "$UNITS/$1" ;;
	*) return 1 ;;
	esac
}

disable_units() {
	stop_ok=1
	trap '' HUP INT TERM PIPE
	systemctl disable --now "$MAIN" >/dev/null 2>&1 || stop_ok=0
	if present "$UNITS/$HELPER"; then systemctl disable --now "$HELPER" >/dev/null 2>&1 || stop_ok=0; fi
	trap 'exit 1' HUP INT TERM PIPE
	[ "$stop_ok" = 1 ] && unit_inactive "$MAIN" || return 1
	if present "$UNITS/$HELPER"; then unit_inactive "$HELPER" || return 1; fi
	return 0
}

# Before removal: both owned units disabled and provably stopped. After an interruption the unit
# files may already be gone; the units must still report exactly inactive.
stop_owned() {
	stop_ok=1
	trap '' HUP INT TERM PIPE
	for unit in "$MAIN" "$HELPER"; do
		if present "$UNITS/$unit"; then systemctl disable --now "$unit" >/dev/null 2>&1 || stop_ok=0; fi
	done
	trap 'exit 1' HUP INT TERM PIPE
	[ "$stop_ok" = 1 ] && unit_inactive "$MAIN" && unit_inactive "$HELPER"
}

# ---------- operations ----------

# The framed digest is the controller's observed baseline, not the value in the ownership record.
# Run both before validation and immediately before switching, with the installer lock still held.
reload_fence() {
	[ "$S_VERSION" = "$H_VERSION" ] && [ "$S_CONFIG" = "$H_BASELINE" ] && [ "$S_SHA" = "$H_SHA" ] && intact
}

no_deploy_dropins() {
	for dir in "$UNITS" /etc/systemd/system.control /run/systemd/system /run/systemd/system.control \
		/run/systemd/transient /run/systemd/generator.early /run/systemd/generator /run/systemd/generator.late \
		/usr/local/lib/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
		for name in "$MAIN" "$HELPER" infra-.service infra-agent-.service infra-agent-docker-.service service; do
			if present "$dir/$name.d"; then return 1; fi
		done
	done
}

# Check the committed files against staged expectations, never an ownership record taken
# after a candidate started. Confine the reuse of the file checks to this operation.
committed_pair_intact() (
	S_VERSION=$N_VERSION S_CONFIG=$N_CONFIG S_SHA=$N_SHA S_HELPER=$N_HELPER
	S_CONFIG_SHA=$N_CONFIG_SHA S_CRED_SHA=$N_CRED_SHA S_MAIN_UNIT=$N_MAIN_UNIT S_HELPER_UNIT=$N_HELPER_UNIT
	no_deploy_dropins && intact
)

deploy() { # install | upgrade | reload
	read_header
	if [ "$OP" = reload ]; then
		expect_fields op version sha256 baseline_config config config_bytes credentials_bytes helper
		{ matches "$HEX_RE" "$H_SHA" && matches "$HEX_RE" "$H_BASELINE"; } || finish failed
	else
		expect_fields op version arch sha256 config config_bytes credentials_bytes binary_bytes helper
		matches "$HEX_RE" "$H_SHA" || finish failed
		{ matches "$SIZE_RE" "$H_BIN_BYTES" && [ "$H_BIN_BYTES" -ge "$MIN_BINARY" ] && [ "$H_BIN_BYTES" -le "$MAX_BINARY" ]; } || finish failed
		check_arch
	fi
	check_release_fields
	classify
	case $OWNED in
	foreign) finish not-owned ;;
	none | tombstone) [ "$OP" = install ] || finish failed ;;
	removing) finish removing ;;
	esac
	if [ "$OP" = reload ]; then reload_fence || finish unverified; fi
	read_exact "$H_CONFIG_BYTES" "$WORK/config.yaml" "$READ_SECS" || finish failed
	read_exact "$H_CRED_BYTES" "$WORK/credentials.env" "$READ_SECS" || finish failed
	{ grep -Fq "\"configHash\":\"$H_CONFIG\"" "$WORK/config.yaml" && grep -Fq "\"version\":\"$H_VERSION\"" "$WORK/config.yaml"; } || finish unverified

	# Unchanged and healthy: nothing to do.
	if [ "$OWNED" = managed ] && [ "$S_VERSION" = "$H_VERSION" ] && [ "$S_CONFIG" = "$H_CONFIG" ] && [ "$S_SHA" = "$H_SHA" ] && [ "$S_HELPER" = "$H_HELPER" ]; then
		ready_pid=$(main_pid || true)
		if { [ "$H_CRED_BYTES" -eq 0 ] || [ "$(digest "$WORK/credentials.env")" = "$S_CRED_SHA" ]; } &&
			check_ready "$S_VERSION" "$S_CONFIG" "$(($(date +%s) - FRESH_SECS))" "" "$S_HELPER"; then
			no_deploy_dropins && intact && [ "$(running_sha "$ready_pid")" = "$H_SHA" ] || finish unverified
			report_ok unchanged
		fi
	fi

	if [ "$OWNED" = none ]; then
		# Record ownership before creating anything, so a failure below leaves a tombstone.
		tombstone_values
		save_state || finish failed
		OWNED=tombstone
	fi
	ensure_user || finish failed
	install -d -m 0755 -o root -g root -- "$ROOT" "$VERSIONS" || finish failed
	install -d -m 0750 -o root -g "$AGENT_USER" -- "$ETC" || finish failed
	find "$ROOT" -mindepth 1 -maxdepth 1 -type d -name '.stage.*' -exec rm -rf -- {} + || true
	STAGE=$(mktemp -d "$ROOT/.stage.XXXXXXXX") || finish failed
	chmod 0711 -- "$STAGE" || finish failed
	install -d -m 0750 -o root -g "$AGENT_USER" -- "$STAGE/etc" || finish failed

	NEW_DIR=0
	BIN=$VERSIONS/$H_VERSION/infra-agent
	if [ "$OP" != reload ]; then
		read_exact "$H_BIN_BYTES" "$STAGE/infra-agent" "$BINARY_SECS" || finish failed
		# Recheck the reviewed digest here, on the target, before the binary is used.
		[ "$(digest "$STAGE/infra-agent")" = "$H_SHA" ] || finish unverified
		chmod 0755 -- "$STAGE/infra-agent" || finish failed
		if present "$VERSIONS/$H_VERSION"; then
			# Releases are immutable: a kept version must hold exactly the reviewed bytes.
			{ [ -d "$VERSIONS/$H_VERSION" ] && [ ! -L "$VERSIONS/$H_VERSION" ] && [ "$(digest "$BIN")" = "$H_SHA" ]; } || finish unverified
		else
			NEW_DIR=1
			BIN=$STAGE/infra-agent
		fi
	elif [ "$(digest "$BIN")" != "$H_SHA" ]; then
		finish unverified
	fi
	[ "$(as_agent "$BIN" version 2>/dev/null)" = "$H_VERSION" ] || finish unverified

	if [ "$H_CRED_BYTES" -gt 0 ]; then
		CRED=$WORK/credentials.env
	elif [ "$OWNED" = managed ] && has_previous && [ "$P_VERSION" = "$H_VERSION" ] && [ "$P_CONFIG" = "$H_CONFIG" ]; then
		CRED=$KEEP/credentials.env
	elif [ "$OWNED" = managed ]; then
		CRED=$ETC/credentials.env
	else
		finish failed
	fi
	stage_file "$WORK/config.yaml" "$STAGE/etc/config.yaml" || finish failed
	stage_file "$CRED" "$STAGE/etc/credentials.env" || finish failed
	config_sha=$(digest "$STAGE/etc/config.yaml")
	cred_sha=$(digest "$STAGE/etc/credentials.env")
	{ matches "$HEX_RE" "$config_sha" && matches "$HEX_RE" "$cred_sha"; } || finish unverified
	# Validate the exact config with the new binary before anything current changes.
	as_agent "$BIN" validate --config "$STAGE/etc/config.yaml" >/dev/null 2>&1 || finish unverified

	if [ "$NEW_DIR" = 1 ]; then
		{ mkdir -m 0755 -- "$STAGE/version" && mv -- "$STAGE/infra-agent" "$STAGE/version/infra-agent"; } || finish failed
	fi
	OLD_BOOT=$(ready_line | cut -d' ' -f4)
	if [ "$OP" = reload ]; then reload_fence || finish unverified; fi
	if [ "$OWNED" = managed ] && { [ "$S_VERSION" != "$H_VERSION" ] || [ "$S_CONFIG" != "$H_CONFIG" ] || [ "$S_SHA" != "$H_SHA" ] ||
		[ "$S_HELPER" != "$H_HELPER" ] || [ "$S_CONFIG_SHA" != "$config_sha" ] || [ "$S_CRED_SHA" != "$cred_sha" ]; }; then
		stage_recovery_pair || finish failed
	fi

	# A final refusal must still leave the existing recovery slot and ownership record intact.
	if [ "$OP" = reload ]; then reload_fence || finish unverified; fi
	no_deploy_dropins || finish not-owned
	if [ "$NEW_DIR" = 1 ]; then mv -T -- "$STAGE/version" "$VERSIONS/$H_VERSION" || finish failed; fi
	if [ "$KEEP_STAGED" = 1 ]; then
		{ rm -rf -- "$KEEP" && mv -T -- "$KEEP.new" "$KEEP"; } || finish failed
		KEEP_STAGED=0
		P_VERSION=$S_VERSION P_CONFIG=$S_CONFIG P_SHA=$S_SHA P_HELPER=$S_HELPER
		save_state || finish failed
	fi
	switch_pair "$H_VERSION" "$STAGE/etc/config.yaml" "$STAGE/etc/credentials.env" "$H_HELPER" capture
	N_INSTALLED=1 N_VERSION=$H_VERSION N_CONFIG=$H_CONFIG N_SHA=$H_SHA N_HELPER=$H_HELPER N_RESTORED=0
	N_CONFIG_SHA=$config_sha N_CRED_SHA=$cred_sha N_MAIN_UNIT=$MAIN_UNIT_SHA N_HELPER_UNIT=''
	if [ "$H_HELPER" = 1 ]; then N_HELPER_UNIT=$HELPER_UNIT_SHA; fi
	save_state || BAD=1
	if [ "$BAD" = 0 ] && wait_ready "$H_VERSION" "$H_CONFIG" "$SWITCHED" "$OLD_BOOT" "$H_HELPER" "$SWITCH_MS" &&
		committed_pair_intact && [ "$(running_sha "$R_PID")" = "$H_SHA" ] && [ "$(date +%s)" -le "$((SWITCHED + READY_SECS))" ]; then
		prune
		report_ok switched
	fi
	# Not ready: restore the kept pair here, or disable a first installation.
	if has_previous; then
		if restore_previous; then
			prune
			emit "IAR-STATE $N_VERSION $N_CONFIG $R_BOOT"
		fi
		finish not-ready
	fi
	disable_units || finish failed
	finish not-ready
}

op_rollback() {
	read_header
	expect_fields op
	classify
	case $OWNED in
	foreign) finish not-owned ;;
	none | tombstone) finish failed ;;
	removing) finish removing ;;
	esac
	if ! has_previous; then
		# Repeated after a completed restore: report the restored pair and change nothing.
		if [ "$S_RESTORED" = 1 ] && check_ready "$S_VERSION" "$S_CONFIG" "$(($(date +%s) - FRESH_SECS))" "" "$S_HELPER"; then
			report_ok
		fi
		# Nothing kept to restore: disable the owned units and restore nothing.
		if disable_units; then finish disabled; fi
		finish failed
	fi
	if restore_previous; then
		prune
		report_ok
	fi
	finish not-ready
}

op_status() {
	read_header
	expect_fields op
	classify
	case $OWNED in
	none) finish absent ;;
	tombstone) if retained_data; then finish retention-pending; fi; finish absent ;;
	removing) finish removing ;;
	foreign) finish not-owned ;;
	esac
	ready_pid=$(main_pid || true)
	if check_ready "$S_VERSION" "$S_CONFIG" "$(($(date +%s) - FRESH_SECS))" "" "$S_HELPER"; then
		# Require both the installed file and systemd's running executable to match.
		INSTALLED_SHA=$(digest "$ROOT/current/infra-agent") || finish not-owned
		[ "$INSTALLED_SHA" = "$S_SHA" ] && intact || finish not-owned
		if [ "$(running_sha "$ready_pid")" = "$INSTALLED_SHA" ]; then report_ok installed; fi
	fi
	if has_previous; then emit "IAR-PREVIOUS $P_VERSION $P_CONFIG"; fi
	finish not-ready
}

# Stops and removes only what this tool installed, and only when its state record proves that.
# Recordings and agent state under /var/lib/infra-agent, the agent user and the ownership
# tombstone stay. Their presence reports retention-pending, not a completed cleanup.
op_remove() {
	read_header
	expect_fields op
	classify
	case $OWNED in
	none) finish absent ;;
	tombstone) if retained_data; then finish retention-pending; fi; finish absent ;;
	foreign) finish not-owned ;;
	esac
	# Nothing is deleted unless both owned units are shown to be stopped.
	stop_owned || finish failed
	# Durable intent before any deletion. Only remove may resume it, after re-verifying what remains.
	if [ "$OWNED" = managed ]; then
		N_INSTALLED=removing
		save_state || finish failed
	fi
	BAD=0
	trap '' HUP INT TERM PIPE
	rm -f -- "$UNITS/$MAIN" "$UNITS/$HELPER" || BAD=1
	systemctl daemon-reload >/dev/null 2>&1 || BAD=1
	rm -f -- "$ETC/config.yaml" "$ETC/credentials.env" "$ETC/config.yaml.new" "$ETC/credentials.env.new" "$ROOT/current" "$ROOT/current.new" || BAD=1
	rm -rf -- "$KEEP" "$KEEP.new" || BAD=1
	# Interrupted deployments can leave staged credentials behind.
	if [ -d "$ROOT" ] && [ ! -L "$ROOT" ]; then
		find "$ROOT" -mindepth 1 -maxdepth 1 -type d -name '.stage.*' -exec rm -rf -- {} + || BAD=1
	fi
	if [ -d "$HELPER_DATA" ] && [ ! -L "$HELPER_DATA" ]; then rm -rf -- "$HELPER_DATA" || BAD=1; fi
	tombstone_values
	prune
	rmdir -- "$VERSIONS" "$ROOT" "$ETC" 2>/dev/null || true
	trap 'exit 1' HUP INT TERM PIPE
	# Keep the removing record (and its digests) until the cleanup is proven complete.
	{ [ "$BAD" = 0 ] && unit_inactive "$MAIN" && unit_inactive "$HELPER" && ! present "$UNITS/$MAIN" &&
		! present "$UNITS/$HELPER" && ! present "$ETC/credentials.env" && ! present "$ROOT/current"; } || finish failed
	save_state || finish failed
	if retained_data; then finish retention-pending; fi
	finish ok
}

# ---------- main ----------

if [ "$#" -eq 1 ]; then OP=$1; fi
emit IAR-BEGIN
trap cleanup EXIT
trap 'exit 1' HUP INT TERM PIPE
case $OP in
install | upgrade | reload | rollback | status | remove) ;;
*) finish failed ;;
esac
[ "$(id -u)" = 0 ] || finish failed
for tool in systemctl sha256sum setpriv timeout flock getent groupadd useradd install mktemp; do
	command -v "$tool" >/dev/null 2>&1 || finish failed
done
exec 9>"$LOCK"
flock -w 60 9 || finish failed
WORK=$(mktemp -d /run/infra-agent-installer-work.XXXXXXXX) || finish failed
# The controller probes again within its SSH readiness budget while cloud-init is still booting.
# A degraded, failed, disabled or unknown initialization never authorizes an install, switch or
# removal. An installation this tool already owns intact may still report its status and restore
# its kept pair, for example after a reboot that left cloud-init degraded.
if command -v cloud-init >/dev/null 2>&1; then
	init_rc=0
	init_status=$(timeout -k 2 10 cloud-init status --wait </dev/null 3>&- 9>&- 2>/dev/null) || init_rc=$?
	if [ "$init_rc" = 124 ]; then finish initializing; fi
	if [ "$init_rc" != 0 ] || ! printf '%s\n' "$init_status" | grep -qx 'status: done'; then
		classify
		case "$OP:$OWNED" in
		status:managed | rollback:managed) ;;
		*) finish failed ;;
		esac
	fi
fi
case $OP in
install | upgrade | reload) deploy ;;
rollback) op_rollback ;;
status) op_status ;;
remove) op_remove ;;
esac
finish failed
`;

export const REMOTE_SCRIPT_SHA256 = digest(REMOTE_SCRIPT);

/** Reads exactly the bundled script from stdin, checks it, runs it with $1 and removes it. */
export const REMOTE_BOOTSTRAP = [
  "PATH=/usr/sbin:/usr/bin:/sbin:/bin", "export PATH",
  "set -eu",
  "umask 077",
  "d=$(mktemp -d /run/infra-agent-installer.XXXXXXXX)",
  'trap "rm -rf -- $d" EXIT',
  'trap "exit 1" HUP INT TERM PIPE',
  `head -c ${Buffer.byteLength(REMOTE_SCRIPT, "latin1")} >"$d/s"`,
  `test "$(sha256sum <"$d/s")" = "${REMOTE_SCRIPT_SHA256}  -" || exit 97`,
  '/bin/sh "$d/s" "$1"',
].join("; ");

/** The constant SSH remote command for one fixed operation: no caller data, no interpolated payload. */
export function remoteCommand(operation: RemoteOperation, user: string): string {
  if (!(REMOTE_OPERATIONS as readonly string[]).includes(operation)) throw new Error("Unknown remote agent operation");
  if (typeof user !== "string" || !SSH_USER.test(user)) throw new Error("Invalid SSH login user");
  const shell = `/bin/sh -c '${REMOTE_BOOTSTRAP}' infra-agent-installer ${operation}`;
  return user === "root" ? `exec ${shell}` : `exec sudo -n -- ${shell}`;
}
