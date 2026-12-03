#!/usr/bin/env bash
# Первичная настройка чистого Ubuntu-сервера под личный кабинет Братства.
# Запускается на сервере от root ПОСЛЕ того, как код залит в /opt/bratstvo
# (это делает deploy/deploy.ps1 с ключом -Bootstrap).
#
#   bash /opt/bratstvo/deploy/setup_server.sh --email you@example.com [--domain lk.example.com]
#
# Без --domain адрес берётся автоматически как <IP-через-дефисы>.sslip.io —
# отдельный домен покупать не нужно, Let's Encrypt такой сертификат выдаёт.
# Скрипт идемпотентен: повторный запуск ничего не ломает.
set -euo pipefail
umask 022

APP_USER=bratstvo
APP_DIR=/opt/bratstvo
DATA_DIR=/var/lib/bratstvo
VENV="$APP_DIR/.venv"
DOMAIN=""
EMAIL=""
PORT=""
PENDING=/var/lib/bratstvo-bootstrap-pending

while [[ $# -gt 0 ]]; do
    case "$1" in
        --domain) DOMAIN="$2"; shift 2 ;;
        --email)  EMAIL="$2";  shift 2 ;;
        --port)   PORT="$2";   shift 2 ;;
        *) echo "Неизвестный аргумент: $1" >&2; exit 1 ;;
    esac
done

if [[ $EUID -ne 0 ]]; then
    echo "Запускать от root: sudo bash $0 ..." >&2
    exit 1
fi

if [[ -e /etc/systemd/system/bratstvo-api.service && ! -f "$PENDING" ]]; then
    echo "Кабинет уже установлен. Для обновления используйте deploy/update_vps.py." >&2
    exit 1
fi
if [[ -z "$EMAIL" ]]; then
    echo "Нужен --email — на него Let's Encrypt пришлёт предупреждение, если сертификат перестанет продлеваться." >&2
    exit 1
fi
if [[ ! "$EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$ ]]; then
    echo "Некорректный --email" >&2
    exit 1
fi

if [[ -f "$PENDING" && -f "$APP_DIR/.env" ]]; then
    saved_domain=$(sed -n 's|^WEBAPP_URL=https://||p' "$APP_DIR/.env")
    saved_port=$(sed -n 's|^API_BASE_URL=http://127.0.0.1:||p' "$APP_DIR/.env")
    if [[ -n "$DOMAIN" && "$DOMAIN" != "$saved_domain" || -n "$PORT" && "$PORT" != "$saved_port" ]]; then
        echo "Повторите первичную настройку с исходным адресом и портом." >&2
        exit 1
    fi
    DOMAIN="$saved_domain"
    PORT="$saved_port"
fi
if [[ -z "$DOMAIN" ]]; then
    IP=$(curl -fsS --max-time 10 https://api.ipify.org || hostname -I | awk '{print $1}')
    # Префикс lk. — чтобы не столкнуться с чужим vhost'ом, если сервер уже кем-то занят:
    # sslip.io резолвит любой поддомен вида что-угодно.1-2-3-4.sslip.io в тот же IP.
    DOMAIN="lk.${IP//./-}.sslip.io"
    echo "Домен не задан — использую $DOMAIN (sslip.io резолвится в $IP)."
fi
if [[ ! "$DOMAIN" =~ ^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$ ]]; then
    echo "Некорректный --domain: нужен обычный DNS-домен без пути и служебных символов" >&2
    exit 1
fi

# Сервер может быть общим с другими проектами — занимать чужой порт нельзя.
if [[ -z "$PORT" ]]; then
    PORT=8000
    while ss -ltn "sport = :$PORT" 2>/dev/null | grep -q LISTEN; do
        PORT=$((PORT + 1))
        [[ $PORT -gt 8020 ]] && { echo "Не нашёл свободный порт в диапазоне 8000-8020" >&2; exit 1; }
    done
fi
if [[ ! "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
    echo "Некорректный --port: ожидается число от 1 до 65535" >&2
    exit 1
fi
echo "Порт бэкенда: $PORT"

PY_OK=$(python3 -c 'import sys; print(1 if sys.version_info >= (3, 11) else 0)' 2>/dev/null || echo 0)
if [[ "$PY_OK" != "1" ]]; then
    echo "Нужен Python 3.11+. Текущий: $(python3 --version 2>&1). На Debian 11/Ubuntu 20.04" >&2
    echo "поставьте новее (deadsnakes PPA или обновите образ) и запустите скрипт снова." >&2
    exit 1
fi

echo "==> Пакеты"
install -m 0600 /dev/null "$PENDING"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq python3 python3-venv python3-pip postgresql nginx certbot \
    python3-certbot-nginx fonts-dejavu-core curl ca-certificates openssl ffmpeg

RAM_MB=$(free -m | awk '/^Mem:/{print $2}')

echo "==> Системный пользователь и каталоги"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
mkdir -p "$APP_DIR" "$DATA_DIR/storage"
chown root:root "$APP_DIR"
chmod 0755 "$APP_DIR"
chown "$APP_USER:$APP_USER" "$DATA_DIR" "$DATA_DIR/storage"
bash "$APP_DIR/deploy/harden_storage.sh"

echo "==> Виртуальное окружение и зависимости"
[[ -d "$VENV" ]] || python3 -m venv "$VENV"
REQUIREMENTS="$APP_DIR/requirements.lock"
[[ -f "$REQUIREMENTS" ]] || { echo "Нет обязательного requirements.lock" >&2; exit 1; }
# На ARM (Oracle Ampere) готовое колесо есть не для каждой версии пакета —
# тогда его надо собрать, а для этого нужен компилятор.
if ! "$VENV/bin/pip" install --quiet --require-hashes -r "$REQUIREMENTS"; then
    echo "    не хватило готовых пакетов ($(uname -m)) — ставлю инструменты сборки"
    apt-get install -y -qq build-essential python3-dev libffi-dev
    "$VENV/bin/pip" install --require-hashes -r "$REQUIREMENTS"
fi

echo "==> PostgreSQL"
systemctl enable --now postgresql
# Машина может быть маленькой и не только нашей — держим Postgres компактным.
# Настройки по умолчанию рассчитаны на сервер побольше, чем 1 ГБ на всех.
PG_CONF_DIR=$(ls -d /etc/postgresql/*/main/conf.d 2>/dev/null | head -1 || true)
if [[ -n "$PG_CONF_DIR" && "$RAM_MB" -lt 2048 ]]; then
    cat > "$PG_CONF_DIR/10-bratstvo-small.conf" <<'PGCONF'
shared_buffers = 64MB
effective_cache_size = 256MB
max_connections = 20
work_mem = 2MB
maintenance_work_mem = 32MB
PGCONF
    systemctl restart postgresql
    echo "    применены компактные настройки (RAM: ${RAM_MB} МБ)"
fi
BACKUP_KEY_FILE=/root/.bratstvo_backup_key
if [[ ! -f "$BACKUP_KEY_FILE" ]]; then
    openssl rand -hex 32 > "$BACKUP_KEY_FILE"
    chmod 600 "$BACKUP_KEY_FILE"
    echo "    создан отдельный ключ шифрования резервных копий"
fi

(cd "$APP_DIR" && "$VENV/bin/python" -m deploy.initial_config "$DOMAIN" "$PORT")
# Процессы входят в группу bratstvo и могут читать секреты, но не менять их.
# Это сохраняет конфигурацию даже при компрометации самого приложения.
chown root:"$APP_USER" "$APP_DIR/.env"
chmod 640 "$APP_DIR/.env"

echo "==> Миграции безопасности"
systemd-run --quiet --wait --pipe --collect --property="User=$APP_USER" \
    --property="WorkingDirectory=$APP_DIR" --property=LoadCredential=data-keyring:/run/bratstvo-keys/data-keyring.json \
    "$VENV/bin/python" -m scripts.release_migrations

echo "==> systemd"
install -m 644 "$APP_DIR/deploy/bratstvo-bot.service" /etc/systemd/system/bratstvo-bot.service
sed "s|__PORT__|$PORT|g" "$APP_DIR/deploy/bratstvo-api.service" > /etc/systemd/system/bratstvo-api.service
chmod 644 /etc/systemd/system/bratstvo-api.service
# Порт держит отдельный сокет-юнит, чтобы перезапуск не рвал соединения
# (объяснение — в самом файле bratstvo-api.socket).
sed "s|__PORT__|$PORT|g" "$APP_DIR/deploy/bratstvo-api.socket" > /etc/systemd/system/bratstvo-api.socket
chmod 644 /etc/systemd/system/bratstvo-api.socket
systemctl daemon-reload
systemctl enable bratstvo-bot bratstvo-api bratstvo-api.socket

echo "==> nginx"
# Свой vhost по server_name. Чужие сайты на этом сервере не трогаем — в том числе
# default: он может обслуживать соседний проект.
if [[ ! -f /etc/nginx/.bratstvo-template.sha256 ]]; then
    sed -e "s|__DOMAIN__|$DOMAIN|g" -e "s|__PORT__|$PORT|g" \
        "$APP_DIR/deploy/nginx-bratstvo.conf" > /etc/nginx/sites-available/bratstvo
fi
ln -sf /etc/nginx/sites-available/bratstvo /etc/nginx/sites-enabled/bratstvo
nginx -t
systemctl reload nginx
sha256sum "$APP_DIR/deploy/nginx-bratstvo.conf" | cut -d' ' -f1 > /etc/nginx/.bratstvo-template.sha256

echo "==> Локальный файрвол"
# У образов Oracle Linux/Ubuntu на Oracle Cloud, кроме облачных Security List,
# есть ещё и локальные правила iptables, где всё кроме 22 порта отбрасывается.
# Без этого шага certbot не подтвердит домен, даже если в облаке порты открыты.
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow 80/tcp >/dev/null
    ufw allow 443/tcp >/dev/null
    echo "    ufw: открыты 80 и 443"
elif command -v iptables >/dev/null && iptables -L INPUT -n 2>/dev/null | grep -qE 'REJECT|DROP'; then
    for p in 80 443; do
        iptables -C INPUT -p tcp --dport "$p" -j ACCEPT 2>/dev/null \
            || iptables -I INPUT 1 -p tcp --dport "$p" -j ACCEPT
    done
    if command -v netfilter-persistent >/dev/null; then
        netfilter-persistent save >/dev/null
        echo "    iptables: открыты 80 и 443, правила сохранены"
    else
        echo "    iptables: открыты 80 и 443 (без netfilter-persistent — после перезагрузки проверьте)"
    fi
else
    echo "    не требуется"
fi

echo "==> HTTPS (Let's Encrypt)"
# Telegram открывает Mini App только по HTTPS с валидным сертификатом.
if [[ ! -d "/etc/letsencrypt/live/$DOMAIN" ]]; then
    # Keep the broadly supported X1 chain and avoid stale X2 trust paths on
    # older clients. Verification and modern TLS protocols remain enabled.
    if ! certbot --nginx -d "$DOMAIN" --key-type rsa --rsa-key-size 2048 --preferred-chain "ISRG Root X1" --non-interactive --agree-tos -m "$EMAIL" --redirect; then
        cat >&2 <<'HINT'

Certbot не смог подтвердить домен. Самая частая причина — закрытые порты
80 и 443 на уровне облака (у некоторых провайдеров это отдельный файрфол/
Security Group поверх ОС, локальный iptables этого скрипта его не видит
и не может открыть сам): проверьте в панели хостера настройки сети/
файрвола для этого сервера и разрешите входящие TCP 80 и 443 отовсюду.

После этого запустите скрипт ещё раз — он продолжит с этого места.
HINT
        exit 1
    fi
else
    # A previous installation can leave a valid certificate on disk while the
    # freshly rendered Nginx site only listens on port 80. Reuse its lineage.
    if ! openssl x509 -in "/etc/letsencrypt/live/$DOMAIN/cert.pem" -noout -checkend 0 >/dev/null; then
        certbot renew --cert-name "$DOMAIN" --non-interactive
    fi
    certbot install --nginx --cert-name "$DOMAIN" --non-interactive --redirect
fi
systemctl enable --now certbot.timer 2>/dev/null || true

echo "==> Проверка кабинета и запуск бота"
APP_DIR="$APP_DIR" BRATSTVO_DEFER_START=1 bash "$APP_DIR/deploy/sync_units.sh"
systemctl start bratstvo-api.socket bratstvo-api
python3 "$APP_DIR/deploy/release_bundle.py" probe "$DOMAIN" "$PORT" --tls-port 443
systemctl start bratstvo-bot
systemctl is-active --quiet bratstvo-api
systemctl is-active --quiet bratstvo-bot
systemctl enable --now bratstvo-backup.timer bratstvo-monitor.timer
unlink "$PENDING"
echo "Кабинет прошёл проверку запуска: https://$DOMAIN"
