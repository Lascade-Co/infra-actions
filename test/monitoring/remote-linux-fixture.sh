#!/bin/sh
# Run ONLY via remote-linux.test.ts in its own disposable networkless container.
set -eu
[ -f /.dockerenv ] && [ -f /fixture/remote.sh ] && [ -f /fixture/remote-systemctl.sh ] || exit 98
mkdir /run/test
cd /run/test
for tool in cp env sleep sha256sum; do ln -s "$(command -v "$tool")" "real-$tool"; done
for shim in systemctl date sleep cloud-init head cp env sha256sum; do ln -s /fixture/remote-systemctl.sh /usr/sbin/"$shim"; done
printf '1800000000\n' > clock
printf '0\n' > seq
mode() { printf '%s\n' "$1" > mode; }
mode normal
state=/var/lib/infra-agent/installer/state
main=infra-agent.service
helper=infra-agent-docker-events.service
ready=/run/infra-agent/ready.json
config=/etc/infra-agent/config.yaml
creds=/etc/infra-agent/credentials.env
verdir=/opt/infra-agent/versions
record=/var/lib/infra-agent/recordings/sample
cursor=/var/lib/infra-agent/state/cursor
old_hash=$(printf '%064d' 1)
new_hash=$(printf '%064d' 2)
arch=linux-amd64
if [ "$(uname -m)" = aarch64 ]; then arch=linux-arm64; fi
fail() { printf 'scenario %s: %s; reply: %s\n' "$scenario" "$1" "$(cat reply 2>/dev/null || true)" >&2; exit 1; }

# Same framing and checksum bootstrap as SSH, fed from a real pipe. The synthetic binary
# is the image's sleep ELF plus a version trailer. systemctl launches only this sleeper.
run() {
  op=$1 v=${2:-1.0.0} token=${3:-synthetic-original}
  hash=$old_hash
  if [ "$v" = 1.0.1 ]; then hash=$new_hash; fi
  printf 'op=%s\n' "$op" > header
  : > payload
  case $op in
    install|upgrade|reload)
      printf '{"configHash":"%s","version":"%s"}\n' "$hash" "$v" > yaml
      printf 'COORDINATOR_TOKEN=%s\n' "$token" > credentials
      printf 'version=%s\n' "$v" >> header
      cat yaml credentials >> payload
      if [ "$op" != reload ]; then
        cat real-sleep > binary
        printf '\n%s\n' "$v" >> binary
        printf 'arch=%s\nsha256=%s\nbinary_bytes=%s\n' "$arch" "$(sha256sum <binary | cut -d' ' -f1)" "$(wc -c <binary)" >> header
        cat binary >> payload
      fi
      if [ "$op" = reload ] && [ -n "${reload_pin:-}" ]; then
        printf 'sha256=%s\nbaseline_config=%s\n' "$reload_pin" "$old_hash" >> header
        if [ "$token" = synthetic-proof ]; then
          hash=$new_hash
          printf '{"configHash":"%s","version":"%s"}\n' "$hash" "$v" > yaml
          cat yaml credentials > payload
        fi
      fi
      printf 'config=%s\nconfig_bytes=%s\ncredentials_bytes=%s\nhelper=1\n' "$hash" "$(wc -c <yaml)" "$(wc -c <credentials)" >> header ;;
  esac
  { cat /fixture/remote.sh; printf '%04d' "$(wc -c <header)"; cat header payload; } |
    timeout -k 2 25 /bin/sh -c "$(cat /fixture/bootstrap)" infra-agent-installer "$op" > reply
}
expect() { grep -Fxq "IAR-RESULT $1" reply || fail "expected $1"; }
old_pair() {
  grep -q "^IAR-STATE 1.0.0 $old_hash boot-" reply && [ "$(readlink /opt/infra-agent/current)" = versions/1.0.0 ] &&
    grep -q "$old_hash" "$config" && grep -q synthetic-original "$creds" && [ -f "$main.active" ] && [ -f "$helper.active" ] || fail 'previous pair not active'
}
recordings() { mkdir -p "$(dirname "$record")" "$(dirname "$cursor")"; printf 'keep' > "$record"; printf 'keep' > "$cursor"; }
retained() { [ "$(cat "$record")" = keep ] && [ "$(cat "$cursor")" = keep ] && getent passwd infra-agent >/dev/null || fail 'retention violated'; }
scenario=$1
case $scenario in
  descriptors) mode descriptors ;;
  deploy-overrides)
    for root in /etc/systemd/system /run/systemd/system; do
      for unit in "$main" "$helper"; do
        mkdir -p "$root/$unit.d"
        run install; expect not-owned
        [ ! -e "$state" ] && [ ! -e calls ] || fail 'touched install with unmanaged drop-ins'
        rmdir "$root/$unit.d"
      done
    done ;;
  overrides)
    mkdir /etc/systemd/system/"$main.d"
    run install; expect not-owned
    rmdir /etc/systemd/system/"$main.d" ;;
  cloud-init)
    mode cloud-fail; run status; expect failed
    mode cloud-busy; run status; expect initializing
    run install; expect initializing
    [ ! -e "$state" ] || fail 'changed state before cloud-init finished'
    mode normal ;;
  disable)
    mode stuck; run install; expect failed
    mode normal; run rollback; expect disabled
    [ ! -f "$main.enabled" ] && [ ! -f "$helper.enabled" ] && [ -f "$config" ] && [ -f "$creds" ] || fail 'disable did not preserve files' ;;
esac
run install; expect ok; old_pair
reload_pin=$(sha256sum < "$verdir/1.0.0/infra-agent" | cut -d' ' -f1)
case $scenario in
  reinstall)
    # A service reset: a fresh install over this tool's own running agent, with a new config and new credentials.
    run install 1.0.1 synthetic-reset; expect ok
    grep -q "^IAR-SWITCH [0-9]* 1.0.1 $new_hash boot-" reply || fail 'reinstall did not prove the actual switch'
    [ "$(readlink /opt/infra-agent/current)" = versions/1.0.1 ] && grep -q "$new_hash" "$config" && grep -q synthetic-reset "$creds" &&
      ! grep -q synthetic-original "$creds" || fail 'reinstall did not replace the pair and its credentials' ;;
  switch-evidence)
    grep -Fxq "IAR-SWITCH 1800000000123 1.0.0 $old_hash boot-1" reply || fail 'install did not prove the actual switch'
    run status; expect ok
    if grep -q '^IAR-SWITCH ' reply; then fail 'status invented a switch'; fi
    run reload 1.0.0 synthetic-proof; expect ok
    grep -Fxq "IAR-SWITCH 1800000016123 1.0.0 $new_hash boot-2" reply || fail 'reload did not prove the actual switch'
    run upgrade 1.0.1; expect ok
    grep -Fxq "IAR-SWITCH 1800000032123 1.0.1 $new_hash boot-3" reply || fail 'upgrade did not prove the actual switch'
    run upgrade 1.0.1; expect ok
    grep -Fxq 'IAR-UNCHANGED' reply || fail 'no-op did not explicitly report unchanged'
    if grep -q '^IAR-SWITCH ' reply; then fail 'no-op invented a switch'; fi ;;
  late-deploy-guard)
    run upgrade 1.0.1 synthetic-second; expect ok
    keep=/var/lib/infra-agent/installer/previous
    [ "$(cat "$keep/identity")" = "1.0.0 $old_hash" ] && grep -q synthetic-original "$keep/credentials.env" || fail 'distinct recovery pair missing'
    cp -p "$state" state-before
    cp -p "$config" config-before
    cp -p "$creds" creds-before
    cp -a "$keep" keep-before
    cp calls calls-before
    mode late-deploy-guard
    run upgrade 1.0.2 synthetic-third; expect not-owned
    [ -d "/run/systemd/system/$helper.d" ] || fail 'late drop-in was not injected'
    [ "$(readlink /opt/infra-agent/current)" = versions/1.0.1 ] && [ "$(cat seq)" = 2 ] || fail 'current pair switched'
    cmp -s config-before "$config" && cmp -s creds-before "$creds" || fail 'current pair changed'
    cmp -s calls-before calls && [ -f "$main.active" ] && [ -f "$helper.active" ] || fail 'guard refusal touched active units'
    cmp -s state-before "$state" && diff -r keep-before "$keep" || fail 'guard refusal changed the recovery slot'
    [ ! -e "$keep.new" ] && [ ! -e "$verdir/1.0.2" ] &&
      [ -z "$(find /opt/infra-agent -maxdepth 1 -name '.stage.*' -print)" ] || fail 'guard refusal left staging debris' ;;
  status-digest)
    run status; expect ok
    grep -Fxq "IAR-INSTALLED $reload_pin 1.0.0 $old_hash boot-1" reply || fail 'status did not prove verified bytes'
    inode_before=$(stat -c %i -- "$verdir/1.0.0/infra-agent")
    mode status-digest; run status; expect not-owned
    [ "$(stat -c %i -- "$verdir/1.0.0/infra-agent")" != "$inode_before" ] || fail 'race rewrote the executing inode'
    if grep -q '^IAR-INSTALLED ' reply; then fail 'status attested bytes changed during readiness'; fi ;;
  reload-status-race|reload-byte-race)
    run status; expect ok
    cp calls old-calls
    inode_before=$(stat -c %i -- "$verdir/1.0.0/infra-agent")
    if [ "$scenario" = reload-status-race ]; then
      # New bytes and a matching ownership record after status, before the reload acquires its lock.
      /fixture/remote-systemctl.sh fixture-replace "$verdir/1.0.0/infra-agent"
      changed=$(sha256sum < "$verdir/1.0.0/infra-agent" | cut -d' ' -f1)
      sed -i "s/^sha256=.*/sha256=$changed/" "$state"
    else
      # Replace actual bytes during recovery staging, after the initial in-lock checks.
      mode reload-byte-race
    fi
    cp "$state" state-before
    run reload 1.0.0 synthetic-proof; expect unverified
    cmp -s state-before "$state" && [ ! -e /var/lib/infra-agent/installer/previous ] &&
      [ ! -e /var/lib/infra-agent/installer/previous.new ] || fail 'reload refusal changed or left recovery material'
    [ "$(sha256sum < "$verdir/1.0.0/infra-agent" | cut -d' ' -f1)" != "$reload_pin" ] || fail 'race did not change actual bytes'
    [ "$(stat -c %i -- "$verdir/1.0.0/infra-agent")" != "$inode_before" ] || fail 'race rewrote the executing inode'
    [ "$(cat seq)" = 1 ] && grep -q "$old_hash" "$config" && grep -q synthetic-original "$creds" || fail 'reload switched after its fence failed'
    if diff old-calls calls | grep -Eq '^> (stop|restart) '; then fail 'mutated units despite failed fence'; fi ;;
  pre-switch-ready)
    mode pre-switch-ready; run upgrade 1.0.1; expect not-ready; old_pair
    if grep -q '^IAR-SWITCH ' reply; then fail 'attested readiness preceding the switch'; fi ;;
  wrong-running|late-config|slow-units)
    mode "$scenario"; run upgrade 1.0.1; expect not-ready; old_pair
    [ "$(cat seq)" = 3 ] || fail 'candidate never started or previous pair did not restart'
    if grep -q '^IAR-SWITCH ' reply; then fail 'attested invalid candidate'; fi ;;
  status-running)
    mode status-running; /usr/sbin/systemctl restart "$main"
    run status; expect not-ready
    if grep -q '^IAR-INSTALLED ' reply; then fail 'attested path instead of running executable'; fi ;;
  install)
    [ "$(cat clock)" -gt 1800000015 ] || fail 'no stability window'
    run status; expect ok; old_pair
    run reload; expect ok; [ "$(cat seq)" = 1 ] || fail 'unnecessary restart' ;;
  cloud-init-recovery)
    run upgrade 1.0.1; expect ok
    # Model a later reboot: degraded cloud-init returns 2, disabled can return 0.
    printf '#!/bin/sh\necho "status: degraded"\nexit 2\n' > degraded
    printf '#!/bin/sh\necho "status: disabled"\n' > inactive
    chmod +x degraded inactive
    ln -sfn /run/test/degraded /usr/sbin/cloud-init
    run status; expect ok
    grep -q "IAR-PREVIOUS 1.0.0 $old_hash" reply || fail 'missing rollback identity after reboot'
    run rollback; expect ok; old_pair
    ln -sfn /run/test/inactive /usr/sbin/cloud-init
    run status; expect ok; old_pair
    run rollback; expect ok; old_pair
    printf 'foreign edit' >> "$config"
    run rollback; if grep -Fxq 'IAR-RESULT ok' reply; then fail 'recovered an unverified installation'; fi ;;
  start-limit|boot-change|crash-loop|helper-restart)
    mode "$scenario"; run upgrade 1.0.1; expect not-ready; old_pair ;;
  credentials)
    mode credentials; run reload 1.0.0 synthetic-rotated; expect not-ready; old_pair ;;
  rollback)
    recordings
    run upgrade 1.0.1; expect ok
    grep -q "IAR-PREVIOUS 1.0.0 $old_hash" reply || fail 'no retained identity'
    run rollback; expect ok; old_pair; retained
    run rollback; expect ok; old_pair; retained ;;
  disable)
    recordings; run rollback; expect disabled; retained
    [ -f "$config" ] && [ -f "$creds" ] && [ -f "$verdir/1.0.0/infra-agent" ] && [ ! -f "$main.active" ] && [ ! -f "$helper.active" ] || fail 'disable did not only stop units'
    # What the next apply does after a first install whose service did not activate: the same pair again, over what was kept.
    run status; expect not-ready
    run install; expect ok; old_pair; retained
    grep -q "^IAR-SWITCH [0-9]* 1.0.0 $old_hash boot-" reply || fail 'install after a disable did not prove the actual switch' ;;
  unsafe-ready)
    grep -q unprivileged /tmp/read-check || fail 'readiness not read as agent'
    mv "$ready" /run/test/real-ready
    mkfifo "$ready"; chown infra-agent:infra-agent "$ready"
    run status; expect not-ready
    mv "$ready" /run/test/pipe; ln -s /run/test/pipe "$ready"
    run status; expect not-ready
    ln -sfn /run/test/real-ready "$ready"; run status; expect not-ready ;;
  overrides)
    mkdir -p /run/systemd/system/"$helper.d"
    run status; expect not-owned; run remove; expect not-owned
    [ -f "$main.active" ] || fail 'modified unmanaged units' ;;
  remove)
    recordings
    cp "$config" backup; printf 'manual' >> "$config"; run remove; expect not-owned; retained
    cp backup "$config"; cp "$state" saved; printf 'unreadable' > "$state"; run remove; expect not-owned
    cp saved "$state"; mode stuck; run remove; expect failed
    [ -f "$helper.active" ] && [ -e /etc/systemd/system/"$helper" ] || fail 'lost live helper'
    mode normal
    mkdir -p /opt/infra-agent/.stage.abcdefgh/etc; cp "$creds" /opt/infra-agent/.stage.abcdefgh/etc/credentials.env
    run remove; expect retention-pending; retained
    [ ! -e /opt/infra-agent/.stage.abcdefgh ] && [ ! -e "$creds" ] && [ ! -e "$config" ] && [ ! -e "$helper.active" ] || fail 'incomplete cleanup'
    run status; expect retention-pending; run remove; expect retention-pending; retained
    # Opting back in reuses the owned tombstone and keeps the recordings.
    run install; expect ok; retained ;;
  resume)
    mode interrupt; if run remove; then fail 'interruption was not simulated'; fi
    grep -Fxq 'installed=removing' "$state" || fail 'removal not journaled'
    mode normal; run status; expect removing
    cp "$creds" original; printf 'manual' >> "$creds"; run remove; expect not-owned
    # Empty state directories created by systemd are not retained data.
    mkdir -p "$(dirname "$record")" "$(dirname "$cursor")"
    cp original "$creds"; run remove; expect ok
    [ ! -f "$creds" ] && [ ! -f "$config" ] || fail 'resume did not remove files'
    run status; expect absent ;;
esac
printf 'PASS %s\n' "$scenario"
