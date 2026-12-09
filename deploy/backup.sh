#!/usr/bin/env bash
# Зашифрованный бэкап базы и загруженных файлов. BACKUP_REMOTE_DIR должен
# указывать на отдельный смонтированный диск или удалённое хранилище.
set -euo pipefail

BACKUP_DIR=${BACKUP_DIR:-/var/backups/bratstvo}
BACKUP_KEY_FILE=${BACKUP_KEY_FILE:-/root/.bratstvo_backup_key}
BACKUP_REMOTE_DIR=${BACKUP_REMOTE_DIR:-}
KEEP_DAYS=${KEEP_DAYS:-14}
APP_DIR=${APP_DIR:-/opt/bratstvo}
STAMP=$(date -u +%Y-%m-%dT%H%M%S-%N)
CODE_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)

if [[ ! -f "$BACKUP_KEY_FILE" ]]; then
    echo "Нет ключа шифрования $BACKUP_KEY_FILE; бэкап не создан" >&2
    exit 1
fi

# Read the same configuration as the services; never source .env as shell code.
# Keep the archive layout storage/... even when STORAGE_DIR has another name.
storage_dir=$(
    cd -- "$APP_DIR" || exit 1
    .venv/bin/python - "$BACKUP_DIR" "$BACKUP_REMOTE_DIR" <<'PY'
import sys
from os.path import abspath
from pathlib import Path
from config import STORAGE_DIR

storage = Path(abspath(STORAGE_DIR))
for destination in filter(None, sys.argv[1:]):
    path = Path(destination)
    if not path.is_absolute():
        raise SystemExit("Каталоги резервных копий должны иметь абсолютные пути")
    if path.resolve().is_relative_to(storage) or Path(abspath(path)).is_relative_to(storage):
        raise SystemExit("Каталог резервных копий не может находиться внутри STORAGE_DIR")
print(storage)
PY
)

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
umask 077
work_dir=$(mktemp -d "$BACKUP_DIR/.work.XXXXXXXX")
writers_stopped=0
active_writers=()

resume_writers() {
    if (( writers_stopped && ${#active_writers[@]} )); then
        systemctl start "${active_writers[@]}" || return
    fi
    writers_stopped=0
}

cleanup() {
    local status=$?
    trap '' HUP INT TERM
    if ! resume_writers; then
        echo 'Не удалось вернуть службы после резервного копирования' >&2
        status=1
    fi
    rm -rf -- "$work_dir" || status=1
    exit "$status"
}

trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

database_config=$(
    cd -- "$APP_DIR" || exit 1
    .venv/bin/python - <<'PY'
import re
from urllib.parse import unquote, urlsplit
from config import DATABASE_URL
value = urlsplit(DATABASE_URL)
name = unquote(value.path.removeprefix('/'))
if value.scheme not in {'postgresql', 'postgresql+asyncpg'} or value.hostname not in {'localhost', '127.0.0.1', '::1'}:
    raise SystemExit('This backup entry point requires the configured local PostgreSQL database')
if not re.fullmatch(r'[a-zA-Z0-9_]{1,63}', name):
    raise SystemExit('Unsupported local PostgreSQL database name')
print(name, value.port or 5432)
PY
)
read -r database_name database_port <<< "$database_config"

# Capture the database and storage at one point with both writers stopped.
writer_units=(bratstvo-api.socket bratstvo-api.service bratstvo-bot.service)
for unit in "${writer_units[@]}"; do
    state=$(systemctl show -p ActiveState --value "$unit")
    case "$state" in
        active|activating|reloading) active_writers+=("$unit") ;;
    esac
done
writers_stopped=1
systemctl stop "${writer_units[@]}"
sudo -u postgres pg_dump --format=custom --port "$database_port" --dbname "$database_name" > "$work_dir/database.dump"

# Open each directory component without following links and pass tar that
# directory as its working directory. Only the application UID reads storage.
sudo -u bratstvo -- /usr/bin/python3 -I - "$storage_dir" > "$work_dir/storage.tar.gz" <<'PY'
import os
from pathlib import Path
import sys

flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
try:
    fd = os.open("/", flags)
    for component in Path(sys.argv[1]).parts[1:]:
        next_fd = os.open(component, flags, dir_fd=fd)
        os.close(fd)
        fd = next_fd
    os.fchdir(fd)
    os.close(fd)
except OSError:
    raise SystemExit("STORAGE_DIR должен быть доступным каталогом без символических ссылок") from None

os.execv("/usr/bin/tar", ["tar", "czf", "-", r"--transform=flags=rh;s,^\.,storage,", "."])
PY
install -m 600 "$APP_DIR/.env" "$work_dir/application.env"
resume_writers

archive_name="bratstvo-$STAMP.tar.gz.enc"
target="$BACKUP_DIR/$archive_name"
tmp_target="$work_dir/$archive_name"
tar czf - -C "$work_dir" database.dump storage.tar.gz application.env \
    | openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$BACKUP_KEY_FILE" -out "$tmp_target"

# Проверяем расшифровку и структуру до публикации файла.
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$BACKUP_KEY_FILE" -in "$tmp_target" \
    | tar tzf - >/dev/null
"$APP_DIR/.venv/bin/python" "$CODE_DIR/scripts/backup_integrity.py" sign "$tmp_target" --key-file "$BACKUP_KEY_FILE"
"$APP_DIR/.venv/bin/python" "$CODE_DIR/scripts/backup_integrity.py" verify "$tmp_target" --key-file "$BACKUP_KEY_FILE"
mv "$tmp_target.hmac" "$target.hmac"
mv "$tmp_target" "$target"

if [[ -n "$BACKUP_REMOTE_DIR" ]]; then
    if [[ ! -d "$BACKUP_REMOTE_DIR" ]]; then
        echo "BACKUP_REMOTE_DIR недоступен: $BACKUP_REMOTE_DIR" >&2
        exit 1
    fi
    install -m 600 "$target.hmac" "$BACKUP_REMOTE_DIR/$archive_name.hmac"
    install -m 600 "$target" "$BACKUP_REMOTE_DIR/$archive_name"
    find "$BACKUP_REMOTE_DIR" -maxdepth 1 -type f -name 'bratstvo-*.tar.gz.enc' -mtime "+$KEEP_DAYS" -delete
    find "$BACKUP_REMOTE_DIR" -maxdepth 1 -type f -name 'bratstvo-*.tar.gz.enc.hmac' -mtime "+$KEEP_DAYS" -delete
fi

find "$BACKUP_DIR" -maxdepth 1 -type f -name 'bratstvo-*.tar.gz.enc' -mtime "+$KEEP_DAYS" -delete
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'bratstvo-*.tar.gz.enc.hmac' -mtime "+$KEEP_DAYS" -delete
echo "Зашифрованный бэкап проверен: $target"
