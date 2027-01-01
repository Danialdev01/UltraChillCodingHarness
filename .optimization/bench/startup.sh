#!/usr/bin/env bash
# Start-up time on an already migrated database:  startup.sh <server-dist> <web-dist> [runs]
here=$(dirname "$0"); v=()
for _ in $(seq "${3:-5}"); do "$here/target.sh" down; v+=("$("$here/target.sh" up "$1" "$2" | grep -oE '[0-9]+ ms' | cut -d' ' -f1)"); done
echo "start-up ms: ${v[*]}; median $(printf '%s\n' "${v[@]}" | sort -n | sed -n "$(( (${#v[@]}+1)/2 ))p")"
sleep 5; echo "idle memory MB: server $(ps -o rss= -p "$(cat "${BENCH_DIR:-/tmp/ucch-opt}/server.pid")" | awk '{print int($1/1024)}'), web $(ps -o rss= -p "$(cat "${BENCH_DIR:-/tmp/ucch-opt}/web.pid")" | awk '{print int($1/1024)}')"
