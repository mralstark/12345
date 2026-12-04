#!/usr/bin/env bash
# New hosts use --bootstrap --email. Every path packages the same committed tree.
set -euo pipefail
server=""
options=()
while (( $# )); do
    case "$1" in
      -s|--server) server=$2; shift 2 ;;
      -p|--port) options+=(--port "$2"); shift 2 ;;
      --bootstrap|--dry-run) options+=("$1"); shift ;;
      --email|--domain|--app-dir) options+=("$1" "$2"); shift 2 ;;
      *) echo "Unknown argument: $1" >&2; exit 2 ;;
    esac
done
[[ -n "$server" ]] || { echo 'Pass --server user@host' >&2; exit 2; }
exec python3 "$(dirname "$0")/update_vps.py" "$server" "${options[@]}"
