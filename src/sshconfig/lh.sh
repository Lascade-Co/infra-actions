#!/usr/bin/env bash
# lh - list the hosts in the ssh config next to this script.
# Published to the ssh config branch by infra-actions (src/sshconfig/lh.sh); don't edit it there.
#
#   lh                 pick a host interactively; Enter copies it to the clipboard (and prints it)
#   lh <words...>      print the hosts matching all the words (case-insensitive); one match is also copied
#   lh -p              update the config (git pull)
#   lh -h              this help
#
# Symlink it into your PATH, e.g.  ln -s ~/.ssh/<clone>/lh /usr/local/bin/lh
# Uses fzf for the picker when it is installed, otherwise a built-in one.
set -euo pipefail

# Replaced by infra-actions with account.github.ssh_config_file.
config_name="ssh_config"

# The real directory of this script, following symlinks (macOS readlink has no -f).
src="${BASH_SOURCE[0]}"
while [ -L "$src" ]; do
  link_dir="$(cd -P "$(dirname "$src")" && pwd)"
  src="$(readlink "$src")"
  case "$src" in /*) ;; *) src="$link_dir/$src" ;; esac
done
dir="$(cd -P "$(dirname "$src")" && pwd)"
config="$dir/$config_name"

usage() { sed -n '2,11p' "$src" | sed 's/^# \{0,1\}//'; }

die() { printf 'lh: %s\n' "$1" >&2; exit "${2:-1}"; }

copy() {
  local copier=""
  if command -v pbcopy >/dev/null 2>&1; then copier="pbcopy"
  elif [ -n "${WAYLAND_DISPLAY:-}" ] && command -v wl-copy >/dev/null 2>&1; then copier="wl-copy"
  elif command -v xclip >/dev/null 2>&1; then copier="xclip -selection clipboard"
  elif command -v xsel >/dev/null 2>&1; then copier="xsel --clipboard --input"
  elif command -v clip.exe >/dev/null 2>&1; then copier="clip.exe"
  fi
  if [ -z "$copier" ]; then
    printf 'lh: no clipboard tool found (pbcopy, wl-copy, xclip, xsel); not copied\n' >&2
    return 0
  fi
  # shellcheck disable=SC2086 # $copier holds a command and its flags
  printf '%s' "$1" | $copier && printf 'Copied %s\n' "$1" >&2
}

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

load_hosts() {
  [ -f "$config" ] || die "no $config_name next to $src"
  hosts=()
  local h
  while IFS= read -r h; do hosts+=("$h"); done < <(
    awk 'tolower($1) == "host" { for (i = 2; i <= NF; i++) if ($i !~ /[*?!]/) print $i }' "$config"
  )
  [ "${#hosts[@]}" -gt 0 ] || die "no hosts in $config"
}

# matches_for <query>: sets matches=() to the hosts that contain every word of the query.
matches_for() {
  local q w h lh ok
  q="$(lower "$1")"
  matches=()
  for h in "${hosts[@]}"; do
    lh="$(lower "$h")"
    ok=1
    for w in $q; do
      case "$lh" in *"$w"*) ;; *) ok=0; break ;; esac
    done
    [ "$ok" -eq 0 ] || matches+=("$h")
  done
}

# The built-in picker: type to filter, Up/Down (or Ctrl-P/Ctrl-N) to move, Enter to pick, Esc to quit.
builtin_pick() {
  local query="$1" sel=0 top=0 rows key rest i n
  local esc=$'\033'
  exec 3<>/dev/tty
  printf '%s[?1049h' "$esc" >&3
  trap 'printf "%s[?1049l" "$esc" >&3; exit 130' INT TERM
  picked=""
  while :; do
    matches_for "$query"
    n=${#matches[@]}
    rows=$(( $(tput lines 2>/dev/null || echo 24) - 2 ))
    [ "$rows" -ge 1 ] || rows=1
    [ "$sel" -lt "$n" ] || sel=$(( n > 0 ? n - 1 : 0 ))
    [ "$sel" -ge "$top" ] || top=$sel
    [ "$sel" -lt $(( top + rows )) ] || top=$(( sel - rows + 1 ))
    {
      printf '%s[H%s[J' "$esc" "$esc"
      printf 'host> %s\n' "$query"
      i=$top
      while [ "$i" -lt "$n" ] && [ "$i" -lt $(( top + rows )) ]; do
        if [ "$i" -eq "$sel" ]; then printf '%s[7m> %s%s[0m\n' "$esc" "${matches[$i]}" "$esc"
        else printf '  %s\n' "${matches[$i]}"; fi
        i=$(( i + 1 ))
      done
      printf '%s[2m  %d/%d%s[0m' "$esc" "$n" "${#hosts[@]}" "$esc"
      printf '%s[1;%dH' "$esc" $(( 7 + ${#query} ))
    } >&3
    IFS= read -rsn1 key <&3 || key=$esc
    case "$key" in
      "") # Enter
        if [ "$n" -gt 0 ]; then picked="${matches[$sel]}"; break; fi ;;
      "$esc")
        rest=""
        IFS= read -rsn2 -t 1 rest <&3 || true
        case "$rest" in
          "[A"|"OA") sel=$(( sel > 0 ? sel - 1 : 0 )) ;;
          "[B"|"OB") sel=$(( sel + 1 )) ;;
          "") break ;; # Esc on its own: quit
        esac ;;
      $'\x10') sel=$(( sel > 0 ? sel - 1 : 0 )) ;; # Ctrl-P
      $'\x0e') sel=$(( sel + 1 )) ;;               # Ctrl-N
      $'\x7f'|$'\b') query="${query%?}"; sel=0; top=0 ;;
      $'\x15') query=""; sel=0; top=0 ;;            # Ctrl-U
      [[:print:]]) query="$query$key"; sel=0; top=0 ;;
    esac
  done
  printf '%s[?1049l' "$esc" >&3
  trap - INT TERM
  exec 3>&-
}

pick() {
  picked=""
  if command -v fzf >/dev/null 2>&1; then
    picked="$(printf '%s\n' "${hosts[@]}" | fzf --query "$1" --prompt 'host> ' --height 40% --reverse)" || true
  else
    { : >/dev/tty; } 2>/dev/null || die "no terminal for the picker; use lh <words>"
    builtin_pick "$1"
  fi
  [ -n "$picked" ] || exit 1
  printf '%s\n' "$picked"
  copy "$picked"
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  -p|--pull)
    [ "$#" -eq 1 ] || die "-p takes no other arguments" 2
    git -C "$dir" pull --ff-only
    load_hosts
    printf '%d hosts\n' "${#hosts[@]}" >&2
    exit 0 ;;
  -*) usage >&2; exit 2 ;;
esac

load_hosts
if [ "$#" -eq 0 ]; then
  pick ""
  exit 0
fi

matches_for "$*"
[ "${#matches[@]}" -gt 0 ] || die "no host matches: $*"
printf '%s\n' "${matches[@]}"
[ "${#matches[@]}" -ne 1 ] || copy "${matches[0]}"
