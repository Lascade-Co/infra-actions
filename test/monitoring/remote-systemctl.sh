#!/bin/sh
# Only used in a fresh offline container. A fake clock advances through the watchdog interval.
set -eu
[ -f /.dockerenv ] && [ -f /fixture/remote.sh ] || exit 98
cd /run/test
mode=$(cat mode)
main=infra-agent.service
helper=infra-agent-docker-events.service
ready=/run/infra-agent/ready.json
if [ "${1:-}" = fixture-validate ]; then
  [ "$(id -un)" = infra-agent ] || exit 10
  if [ "$mode" = descriptors ]; then
    [ "$(readlink /proc/self/fd/0)" = /dev/null ] && [ ! -e /proc/self/fd/3 ] && [ ! -e /proc/self/fd/9 ] || exit 11
  fi
  case $3 in
    version) tail -n 1 -- "$2" ;;
    validate) [ "$4" = --config ] && [ -r "$5" ] && [ -r "$(dirname "$5")/credentials.env" ] || exit 12 ;;
    *) exit 13 ;;
  esac
  exit 0
fi
replace_fixture_exe() {
  # Native Linux refuses writes to the currently executing inode (ETXTBSY).
  # Keep the replacement in the same directory so the rename is atomic.
  replacement=$1.fixture-new
  /run/test/real-cp -p -- "$1" "$replacement" &&
    printf '\n# replaced fixture executable\n' >> "$replacement" &&
    mv -fT -- "$replacement" "$1" || { rm -f -- "$replacement"; return 1; }
}
if [ "${1:-}" = fixture-replace ]; then
  replace_fixture_exe "$2"
  exit 0
fi
advance_clock() { printf '%s\n' "$(($(cat clock) + $1))" > clock; }
stop_fixture() {
  if [ -f "$main.pid" ]; then kill "$(cat "$main.pid")" 2>/dev/null || true; rm -f "$main.pid" guest-exe; fi
}
start_fixture() {
  "$1" 120 </dev/null >/dev/null 2>&1 3>&- 9>&- &
  proc=$!
  printf '%s\n' "$proc" > "$main.pid"
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    actual=$(readlink "/proc/$proc/exe" || true)
    if [ "$actual" = "$(readlink -f "$1")" ]; then return 0; fi
    if [ "$actual" = /usr/bin/qemu-x86_64 ] && grep -zFxq -- "$1" "/proc/$proc/cmdline"; then
      # The emulated image's /proc/exe names QEMU, not the guest ELF. Keep the observed
      # fixture guest bytes separately for the hash shim; native runs use real /proc.
      /run/test/real-cp -- "$1" guest-exe
      return 0
    fi
    /run/test/real-sleep 0.02
  done
  printf 'fixture exe did not launch: %s\n' "$(readlink "/proc/$proc/exe" || true)" >&2
  return 1
}
case ${0##*/} in
  cloud-init)
    [ "$*" = 'status --wait' ] || exit 1
    case $mode in cloud-fail) exit 1 ;; cloud-busy) exit 124 ;; esac
    printf 'status: done\n'; exit 0 ;;
  head)
    if [ "${4:-}" = "$ready" ]; then
      if [ "$(id -un)" = infra-agent ]; then printf 'unprivileged\n' >> /tmp/read-check; fi
    fi
    exec /usr/bin/head "$@" ;;
  date)
    case $1 in
      +%s%3N) printf '%s123\n' "$(cat clock)" ;;
      +%s) cat clock ;;
      *) exit 99 ;;
    esac
    exit 0 ;;
  env)
    case " $* " in
      *' -- /opt/infra-agent/'*)
        for arg do
          shift
          case $arg in
            /opt/infra-agent/*/infra-agent) set -- "$@" /fixture/remote-systemctl.sh fixture-validate "$arg" ;;
            *) set -- "$@" "$arg" ;;
          esac
        done ;;
    esac
    exec /run/test/real-env "$@" ;;
  sha256sum)
    if [ -f guest-exe ] && [ -f "$main.pid" ]; then
      exe=/proc/$(cat "$main.pid")/exe
      if [ "$*" = "-- $exe" ] && [ "$(readlink "$exe" || true)" = /usr/bin/qemu-x86_64 ]; then
        exec /run/test/real-sha256sum -- guest-exe
      fi
    fi
    exec /run/test/real-sha256sum "$@" ;;
  cp)
    case "$mode:$*" in
      reload-byte-race:*'/installer/previous.new/config.yaml') replace_fixture_exe /opt/infra-agent/current/infra-agent ;;
      late-deploy-guard:*'/installer/previous.new/config.yaml') mkdir -p "/run/systemd/system/$helper.d" ;;
    esac
    exec /run/test/real-cp "$@" ;;
  sleep)
    advance=$1
    if [ -f limited ]; then advance=60; fi
    if [ "$mode" = pre-switch-ready ] && [ "$advance" = 2 ] && [ -e candidate ]; then advance=110; fi
    advance_clock "$advance"
    if [ "$advance" -gt 15 ] && [ -e candidate ]; then
      case $mode in
        crash-loop) printf '1\n' > "$main.count" ;;
        boot-change) sed -i 's/"bootId":"[^"]*"/"bootId":"new-boot"/' "$ready" ;;
        helper-restart) printf '1\n' > "$helper.count" ;;
      esac
    fi
    exit 0 ;;
  systemctl) ;;
  *) exit 99 ;;
esac
printf '%s\n' "$*" >> calls
for unit do :; done
case $1 in
  daemon-reload)
    if [ "$mode" = interrupt ] && [ ! -e /etc/systemd/system/$main ]; then
      # Fail after unit deletion but before cleanup finishes, only in this test process tree.
      kill -KILL "$PPID"
    fi
    if [ "$mode" = slow-units ] && [ "$(readlink /opt/infra-agent/current)" = versions/1.0.1 ]; then advance_clock 40; fi ;;
  enable)
    [ ! -e "limited.$unit" ] && touch "$unit.enabled" || exit 1 ;;
  is-active)
    if [ "$mode" = status-digest ] && [ "$unit" = "$main" ]; then
      replace_fixture_exe /opt/infra-agent/current/infra-agent
    fi
    if [ -f "$unit.active" ]; then
      if [ "$2" != --quiet ]; then printf 'active\n'; fi
    else
      if [ "$2" != --quiet ]; then printf 'inactive\n'; fi
      # As real systemd does: 4 for a unit it does not know, such as one whose file is gone.
      [ -e "/etc/systemd/system/$unit" ] || exit 4
      exit 3
    fi ;;
  reset-failed)
    shift
    for u do rm -f "limited.$u"; printf '0\n' > "$u.count"; done
    rm -f limited ;;
  show)
    case $3 in
      MainPID) [ -f "$unit.pid" ] && cat "$unit.pid" || printf '0\n' ;;
      NRestarts) [ -f "$unit.count" ] && cat "$unit.count" || printf '0\n' ;;
      *) exit 99 ;;
    esac ;;
  stop|disable)
    if [ "$1" = disable ]; then
      if [ "$mode" = stuck ] && [ "$unit" = "$helper" ]; then exit 1; fi
      rm -f "$unit.enabled"
    fi
    rm -f "$unit.active"
    if [ "$unit" = "$main" ]; then stop_fixture; rm -f "$ready" candidate; fi ;;
  restart)
    [ ! -e "limited.$unit" ] && [ -e "$unit.enabled" ] || exit 1
    touch "$unit.active"
    [ "$unit" = "$main" ] || exit 0
    v=$(basename "$(readlink /opt/infra-agent/current)")
    hash=$(sed -n 's/.*"configHash":"\([a-f0-9]*\)".*/\1/p' /etc/infra-agent/config.yaml)
    if [ "$v" = 1.0.1 ] || grep -q synthetic-rotated /etc/infra-agent/credentials.env; then
      touch candidate
      case $mode in
        start-limit|credentials)
          touch limited "limited.$main" "limited.$helper"
          rm -f "$unit.active"; exit 0 ;;
      esac
    fi
    if [ "$mode" = stuck ]; then rm -f "$unit.active"; exit 1; fi
    exe=/opt/infra-agent/current/infra-agent
    if [ "$mode" = status-running ] || { [ "$mode" = wrong-running ] && [ "$v" = 1.0.1 ]; }; then
      stop_fixture
      # Start different bytes, then leave the expected path itself unmodified for the verifier.
      cp "$exe" /run/test/wrong-agent; printf '\n# different executable\n' >> /run/test/wrong-agent
      exe=/run/test/wrong-agent
    fi
    case "$mode:$v" in
      late-config:1.0.1) printf '\n ' >> /etc/infra-agent/config.yaml ;;
      slow-units:1.0.1) advance_clock 65 ;;
    esac
    start_fixture "$exe"
    mkdir -p /run/infra-agent
    n=$(($(cat seq) + 1)); printf '%s\n' "$n" > seq
    fraction=456
    if [ "$mode" = pre-switch-ready ] && [ "$v" = 1.0.1 ]; then fraction=001; fi
    printf '{"v":1,"id":"heartbeat:x","service":"svc.example.com","node":"svc.example.com","at":%s%s,"kind":"heartbeat","payload":{"version":"%s","configHash":"%s","bootId":"boot-%s","features":[]}}' "$(cat clock)" "$fraction" "$v" "$hash" "$n" > "$ready"
    chown -R infra-agent:infra-agent /run/infra-agent ;;
  *) exit 99 ;;
esac
