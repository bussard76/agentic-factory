#!/usr/bin/env bash
# Appends one line per minute to ~/load.log: load, memory, PSI, agent and test process counts, gate waiters of this project.
# Several projects on one host share ~/load.log, so every line ends in project=<name>; the machine values are the same in each,
# gatewaiters counts this project's gate queue only. The name is the first argument (start passes it), else FACTORY_PROJECT, else the
# factory.config.json next to this script (the Controller directory of this project), else "factory".
# Start once per boot (e.g. from the Controller's first cycle): nohup bash <controller dir>/loadlog.sh &
HERE="$(cd "$(dirname "$0")" && pwd)"
PROJECT="${1:-${FACTORY_PROJECT:-$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).project.name)}catch{console.log("factory")}' "$HERE/factory.config.json" 2>/dev/null)}}"
TMP="${TMPDIR:-/tmp}"
SELF="$HERE/$(basename "$0")"
# Said on its output and in the log: start discards the output.
ending() { echo "$(date +%H:%M) loadlog: ending, $SELF is gone (the Controller directory was removed or moved) project=$PROJECT" | tee -a "$HOME/load.log"; exit 0; }
while true; do   # ends below, when this file is gone: its Controller directory was removed
  psi() { awk '/^some/{for(i=1;i<=NF;i++) if($i ~ /^avg10=/){split($i,a,"="); printf "%s", a[2]}}' "/proc/pressure/$1" 2>/dev/null; }
  if [ -r /proc/loadavg ]; then
    load=$(cut -d' ' -f1-3 /proc/loadavg); used=$(free -m | awk '/Mem/{print $3}'); total=$(free -m | awk '/Mem/{print $2}'); avail=$(free -m | awk '/Mem/{print $7}')
  else   # macOS
    load=$(sysctl -n vm.loadavg | tr -d '{}' | awk '{print $1" "$2" "$3}'); total=$(( $(sysctl -n hw.memsize) / 1048576 ))
    avail=$(vm_stat | awk -v ps="$(sysctl -n hw.pagesize)" '/Pages (free|inactive|speculative)/{gsub("\\.","",$NF); s+=$NF} END{print int(s*ps/1048576)}'); used=$(( total - avail ))
  fi
  waiters=0; for d in "$TMP"/"$PROJECT"-gate-*/; do [ -d "$d" ] && waiters=$(( waiters + $(ls "$d" 2>/dev/null | grep -c '^ticket-') )); done
  printf '%s load=%s mem=%s/%sMB avail=%sMB psi_cpu=%s psi_mem=%s psi_io=%s agents=%s vitest=%s playwright=%s gatewaiters=%s project=%s\n' \
    "$(date +%H:%M)" "$load" "$used" "$total" "$avail" "$(psi cpu)" "$(psi memory)" "$(psi io)" \
    "$(pgrep -f '(^|/)(codex|claude|pi)( |$)' 2>/dev/null | wc -l | tr -d ' ')" "$(pgrep -f '(^|/)vitest( |$)' 2>/dev/null | wc -l | tr -d ' ')" "$(pgrep -f '(^|/)playwright( |$)' 2>/dev/null | wc -l | tr -d ' ')" "$waiters" "$PROJECT" >> "$HOME/load.log"
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 5; [ -f "$SELF" ] || ending; done   # one line a minute
done
