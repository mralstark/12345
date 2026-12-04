#!/usr/bin/env bash
# Clean-host install only. Existing working installations use activate_release.sh.
set -euo pipefail
umask 077
app=$1 archive=$2 checksum=$3 email=$4 domain=$5
[[ "$EUID" == 0 && "$app" == /opt/bratstvo && "$checksum" =~ ^[0-9a-f]{64}$ ]]
exec 9>/run/lock/bratstvo-deploy.lock
flock -n 9
[[ ! -L "$app" && ! -e /etc/systemd/system/bratstvo-api.service ]] || {
    echo 'Found an installed service. Use the normal upgrade.' >&2; exit 1;
}
stage=$(mktemp -d /opt/bratstvo-bootstrap-XXXXXXXX)
chmod 0700 "$stage"
install -m 0600 "$archive" "$stage/code.tar.gz"
printf '%s  %s\n' "$checksum" "$stage/code.tar.gz" | sha256sum --check --status
install -d -m 0755 "$app"
if [[ -n "$(find "$app" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
    echo 'Application directory already contains files. Resume the installed setup or use the normal upgrade.' >&2
    exit 1
fi
tar --no-same-owner -xzf "$stage/code.tar.gz" -C "$app"
chmod -R u=rwX,go=rX "$app"
args=(--email "$email")
if [[ -n "$domain" ]]; then args+=(--domain "$domain"); fi
bash "$app/deploy/setup_server.sh" "${args[@]}"
