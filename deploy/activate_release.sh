#!/usr/bin/env bash
# Run as root under the deployment lock. App runtime paths are the units' paths.
set -Eeuo pipefail
umask 077
app=$1
archive=$2
checksum=$3
[[ "$app" == /opt/bratstvo && ! -L "$app" && -f "$app/.env" && ! -L "$app/.env" && -d "$app/.venv" ]]
[[ "$checksum" =~ ^[0-9a-f]{64}$ ]]
exec 9>/run/lock/bratstvo-deploy.lock
flock -n 9 || { echo 'Another deployment is running'; exit 1; }

# Only these code paths may be replaced. The database, keyring, .env, private
# storage, backups and any unrecognised operator files stay at their old paths.
releases="${app}-releases"
install -d -m 0711 -o root -g root "$releases"
if [[ -L "$releases/incomplete" ]]; then
    echo "An interrupted release requires recovery: $(readlink "$releases/incomplete")" >&2
    exit 1
fi
bundle=$(mktemp -d "$releases/release-XXXXXXXX")
chmod 0755 "$bundle"
install -d -m 0755 "$bundle/source"
install -d -m 0700 "$bundle/previous" "$bundle/rejected"
install -m 0600 "$archive" "$bundle/source.tar.gz"
printf '%s  %s\n' "$checksum" "$bundle/source.tar.gz" | sha256sum --check --status
tar --no-same-owner -xzf "$bundle/source.tar.gz" -C "$bundle/source"
install -m 0644 "$bundle/source/deploy/release_bundle.py" "$bundle/release_bundle.py"
mapfile -t runtime < <(python3 "$bundle/release_bundle.py" paths)
(( ${#runtime[@]} > 0 ))
# Older bootstrap versions made the service user the owner of the release tree.
# Protect only executable source/venv paths, including those a rollback will restore.
chown root:root "$app"
chmod 0755 "$app"
for item in "${runtime[@]}" .venv; do
    entry="$app/$item"
    if [[ -L "$entry" ]]; then
        [[ "$item" == .venv && "$(realpath -e "$entry")" == "$releases"/release-*/env ]] || {
            echo "Unexpected symlink in the existing runtime: $item" >&2; exit 1;
        }
        continue  # versioned environments are installed read-only for the service
    fi
    if [[ -e "$entry" ]]; then
        find -P "$entry" -xdev \( -type f -o -type d \) -exec chown root:bratstvo {} + -exec chmod u=rwX,g=rX,o= {} +
    fi
done
chmod -R u=rwX,go=rX "$bundle/source"
python3 -m venv "$bundle/env"
"$bundle/env/bin/python" -m pip install --quiet --require-hashes -r "$bundle/source/requirements.lock"
chmod -R go+rX "$bundle/env"
(cd "$bundle/source"; "$bundle/env/bin/python" -m scripts.release_migrations --plan) > "$bundle/migrations.txt"
printf '%s\n' "$checksum" > "$bundle/source.sha256"
units=(bratstvo-api.socket bratstvo-api.service bratstvo-bot.service bratstvo-monitor.service bratstvo-monitor.timer bratstvo-backup.service bratstvo-backup.timer)
timers=(bratstvo-monitor.timer bratstvo-backup.timer)
install -d -m 0700 "$bundle/units"
for unit in "${units[@]}"; do
    if [[ -e /etc/systemd/system/$unit ]]; then cp -p "/etc/systemd/system/$unit" "$bundle/units/$unit"; fi
done
for unit in "${timers[@]}"; do
    if systemctl is-active --quiet "$unit"; then touch "$bundle/units/$unit.active"; fi
done
# Some legacy installs predate the backup unit. Use the reviewed new unit only
# when one is absent; operator-managed unit overrides remain intact.
if ! systemctl cat bratstvo-backup.service >/dev/null 2>&1; then
    install -m 0644 "$bundle/source/deploy/bratstvo-backup.service" /etc/systemd/system/
    systemctl daemon-reload
fi
systemctl start bratstvo-backup.service

cert_site=/etc/nginx/sites-available/bratstvo
stamp=/etc/nginx/.bratstvo-template.sha256
cp -p "$cert_site" "$bundle/previous.nginx"
cp -p "$stamp" "$bundle/previous.nginx-stamp"
existing=()
for item in "${runtime[@]}"; do
    if [[ -e "$app/$item" ]]; then existing+=("$item"); fi
done
tar --exclude='__pycache__' -czf "$bundle/previous-code.tar.gz" -C "$app" -- "${existing[@]}"
chgrp bratstvo "$bundle/previous-code.tar.gz"
chmod 0640 "$bundle/previous-code.tar.gz"
run_app() {
    systemd-run --quiet --wait --pipe --collect --property=User=bratstvo --property="WorkingDirectory=$app" \
        --property=LoadCredential=data-keyring:/run/bratstvo-keys/data-keyring.json \
        --property=RuntimeDirectory=bratstvo-release-credential --property=RuntimeDirectoryMode=0700 \
        /bin/bash -ec 'umask 077
            install -m 0600 "$CREDENTIALS_DIRECTORY/data-keyring" "$RUNTIME_DIRECTORY/data-keyring.json"
            export DATA_ENCRYPTION_KEY_FILE="$RUNTIME_DIRECTORY/data-keyring.json"
            unset CREDENTIALS_DIRECTORY
            exec "$@"' -- "$app/.venv/bin/python" "$@"
}

# Persist ownership of the old and new paths before the switch. No data backup
# is automatically restored: writes acknowledged after a cutover must survive.
probe() {
    local host port
    read -r host port < <(run_app -c 'from config import WEBAPP_URL, API_BASE_URL; from urllib.parse import urlsplit; print(urlsplit(WEBAPP_URL).hostname, urlsplit(API_BASE_URL).port or 80)')
    python3 "$bundle/release_bundle.py" probe "$host" "$port" "$@"
}
candidate_version=$(cd "$bundle/source"; python3 -B -c 'from pathlib import Path; from utils.client_assets import asset_names,release_id; web=Path("webapp"); print(release_id(web,asset_names(web)))')
probe > "$bundle/previous-client.json"
previous_version=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$bundle/previous-client.json")
restore() {
    local failure=${1:-1}
    trap - ERR INT TERM HUP
    set -e
    pause_timers
    systemctl stop bratstvo-api.socket bratstvo-api bratstvo-bot
    if [[ -f "$bundle/migrations-started" && ! -f "$bundle/previous-reader-approved" ]]; then
        if ! run_app -m scripts.check_rollback_compatibility "$bundle/previous-code.tar.gz"; then
            if run_app -m scripts.check_rollback_compatibility --pre-messaging "$bundle/previous-code.tar.gz"; then
                run_app -m scripts.migrate_messaging --rollback-inventory
                run_app -m scripts.check_rollback_compatibility "$bundle/previous-code.tar.gz"
            else
                echo "Previous reader incompatible. Writers stopped; keep data. Recovery bundle $bundle" >&2
                exit 3
            fi
        fi
        # A power loss during filesystem restoration can leave neither Python
        # environment runnable. Persist this successful gate while writers are stopped.
        touch "$bundle/previous-reader-approved"
        sync "$bundle/previous-reader-approved" "$bundle"
    fi
    python3 "$bundle/release_bundle.py" restore "$app" "$bundle"
    cp -p "$bundle/previous.nginx" "$cert_site"
    cp -p "$bundle/previous.nginx-stamp" "$stamp"
    nginx -t
    systemctl reload nginx
    restore_units
    systemctl start bratstvo-api.socket bratstvo-api
    probe --version "$previous_version" --tls-port 443 > "$bundle/restored-client.json"
    systemctl start bratstvo-bot
    systemctl is-active --quiet bratstvo-api
    systemctl is-active --quiet bratstvo-bot
    resume_timers
    unlink "$releases/incomplete"
    echo "Previous code, environment and proxy restored. Bundle $bundle" >&2
    exit "$failure"
}
# Restore rendered host units, including local variations and absent old units.
pause_timers() {
    local timer service
    for timer in "${timers[@]}"; do
        if systemctl is-active --quiet "$timer"; then systemctl stop "$timer"; fi
        service="${timer%.timer}.service"
        # A timer can already have started a job. Let that job complete before replacing files.
        if systemctl cat "$service" >/dev/null 2>&1; then
            while [[ "$(systemctl show "$service" -p ActiveState --value)" =~ ^(activating|active|deactivating)$ ]]; do
                sleep 1
            done
        fi
    done
}
resume_timers() {
    local timer
    for timer in "${timers[@]}"; do
        if [[ -f "$bundle/units/$timer.active" ]]; then systemctl start "$timer"; fi
    done
}
restore_units() {
    for unit in "${units[@]}"; do
        if [[ -e "$bundle/units/$unit" ]]; then cp -p "$bundle/units/$unit" "/etc/systemd/system/$unit"
        elif [[ -e /etc/systemd/system/$unit ]]; then unlink "/etc/systemd/system/$unit"; fi
    done
    systemctl daemon-reload
}
{
    printf '#!/usr/bin/env bash\nset -euo pipefail\n'
    declare -p app bundle releases cert_site stamp units timers previous_version
    declare -f run_app probe pause_timers resume_timers restore_units restore
    cat <<'RECOVERY'
exec 9>/run/lock/bratstvo-deploy.lock
flock -n 9
if [[ $# -eq 1 && $1 == --rollback-active ]]; then
    [[ ! -e "$releases/incomplete" && ! -L "$releases/incomplete" && -f "$bundle/client-version.json" ]] || {
        echo 'A release is incomplete or this candidate never became active.' >&2; exit 1;
    }
    python3 "$bundle/release_bundle.py" check-active "$app" "$bundle"
    ln -s "$bundle" "$releases/incomplete"
elif [[ $# -ne 0 ]]; then
    echo 'Use no arguments for an interrupted switch, or --rollback-active for the current release.' >&2
    exit 2
fi
[[ "$(readlink "$releases/incomplete")" == "$bundle" ]]
restore 0
RECOVERY
} > "$bundle/recover.sh"
chmod 0700 "$bundle/recover.sh"
ln -s "$bundle" "$releases/incomplete"
trap 'failure=$?; if (( BASH_SUBSHELL > 0 )); then exit "$failure"; fi; restore "$failure"' ERR
trap 'restore 130' INT
trap 'restore 143' TERM HUP
pause_timers
systemctl stop bratstvo-api.socket bratstvo-api bratstvo-bot
python3 "$bundle/release_bundle.py" switch "$app" "$bundle"
APP_DIR="$app" BRATSTVO_DEFER_START=1 bash "$app/deploy/sync_units.sh"
touch "$bundle/migrations-started"
run_app -m scripts.release_migrations
systemctl start bratstvo-api.socket bratstvo-api
probe --version "$candidate_version" --tls-port 443 > "$bundle/client-version.json"
systemctl start bratstvo-bot
systemctl is-active --quiet bratstvo-api
systemctl is-active --quiet bratstvo-bot
resume_timers
unlink "$releases/incomplete"
trap - ERR INT TERM HUP
echo "Release active. Previous code and dependencies: $bundle"
