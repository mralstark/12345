#!/usr/bin/env bash
# Доставляет описания служб из каталога проекта в систему. Запускается на
# сервере из deploy.sh, сразу после заливки кода и до перезапуска.
#
# Зачем: описание службы существует в двух копиях — в проекте
# (/opt/bratstvo/deploy) и в системе (/etc/systemd/system). Systemd читает
# только вторую. Обычный деплой обновлял первую и не трогал вторую, поэтому
# правка предела памяти или строки запуска молча не доезжала: деплой говорил
# «Готово», служба перезапускалась и работала по-старому.
#
# Настройку nginx здесь НЕ трогаем, и это важно. После первичной установки её
# правит certbot — дописывает сертификаты и перенаправление на HTTPS. Шаблон в
# проекте про них ничего не знает, и перезапись шаблоном снесла бы HTTPS.
# Автоматическая миграция ниже меняет только известный upload location и
# устаревший комментарий о встраивании, сохраняя TLS и остальной vhost.
# Неизвестные изменения по-прежнему блокируются.
set -euo pipefail

APP_DIR=${APP_DIR:-/opt/bratstvo}
ENV_FILE="$APP_DIR/.env"

# All deployment entry points retain private imported/uploaded data permissions.
if [ -f "$APP_DIR/deploy/harden_storage.sh" ]; then
    bash "$APP_DIR/deploy/harden_storage.sh"
fi

value_from_env() {
    [ -f "$ENV_FILE" ] || return 0
    sed -n "s|^$1=||p" "$ENV_FILE" | tail -1
}

# Порт и домен берём с самого сервера: deploy.sh их не знает, а .env — знает.
API_BASE_URL=$(value_from_env API_BASE_URL)
WEBAPP_URL=$(value_from_env WEBAPP_URL)
PORT=$(printf '%s' "$API_BASE_URL" | sed -n 's|.*:\([0-9]\{2,5\}\)/*$|\1|p')
DOMAIN=$(printf '%s' "$WEBAPP_URL" | sed -e 's|^https\{0,1\}://||' -e 's|/.*$||')
PORT=${PORT:-8000}

units_changed=0
socket_changed=0

install_if_changed() {  # <файл в проекте> <путь в системе> <что это>
    local src="$1" dst="$2" label="$3" tmp
    [ -f "$src" ] || return 0
    tmp=$(mktemp)
    sed -e "s|__PORT__|$PORT|g" -e "s|__DOMAIN__|$DOMAIN|g" "$src" > "$tmp"
    if [ -f "$dst" ] && cmp -s "$tmp" "$dst"; then
        rm -f "$tmp"
        return 0
    fi
    install -m 644 "$tmp" "$dst"
    rm -f "$tmp"
    echo "    обновлено описание: $label"
    units_changed=1
    [ "$label" = "bratstvo-api.socket" ] && socket_changed=1
    return 0
}

install_if_changed "$APP_DIR/deploy/bratstvo-api.service" /etc/systemd/system/bratstvo-api.service bratstvo-api.service
install_if_changed "$APP_DIR/deploy/bratstvo-api.socket"  /etc/systemd/system/bratstvo-api.socket  bratstvo-api.socket
install_if_changed "$APP_DIR/deploy/bratstvo-bot.service" /etc/systemd/system/bratstvo-bot.service bratstvo-bot.service
install_if_changed "$APP_DIR/deploy/bratstvo-monitor.service" /etc/systemd/system/bratstvo-monitor.service bratstvo-monitor.service
install_if_changed "$APP_DIR/deploy/bratstvo-monitor.timer" /etc/systemd/system/bratstvo-monitor.timer bratstvo-monitor.timer
install_if_changed "$APP_DIR/deploy/bratstvo-backup.service" /etc/systemd/system/bratstvo-backup.service bratstvo-backup.service
install_if_changed "$APP_DIR/deploy/bratstvo-backup.timer" /etc/systemd/system/bratstvo-backup.timer bratstvo-backup.timer

if [ "$units_changed" = "1" ]; then
    systemctl daemon-reload
    # Сокет перезапускаем только если поменялся он сам: это единственный
    # момент, когда порт всё-таки закрывается на мгновение.
    if [ "$socket_changed" = "1" ] && [ "${BRATSTVO_DEFER_START:-0}" != 1 ]; then
        echo "    перезапускаю порт (описание сокета изменилось)"
        systemctl restart bratstvo-api.socket
    fi
fi

if [ "${BRATSTVO_DEFER_START:-0}" != 1 ] && [ -f /etc/systemd/system/bratstvo-monitor.timer ]; then
    systemctl enable --now bratstvo-monitor.timer
fi

# --- nginx: запрещаем тихий drift ---------------------------------------------
# Сверяем не с файлом в системе (его правил certbot, разойдётся всегда), а с
# отпечатком шаблона на момент последней установки.
NGINX_TEMPLATE="$APP_DIR/deploy/nginx-bratstvo.conf"
NGINX_STAMP=/etc/nginx/.bratstvo-template.sha256

if [ -f "$APP_DIR/deploy/migrate_nginx_article_uploads.py" ]; then
    python3 "$APP_DIR/deploy/migrate_nginx_article_uploads.py" "$NGINX_TEMPLATE" "$NGINX_STAMP" /etc/nginx/sites-available/bratstvo
fi

if [ -f "$NGINX_TEMPLATE" ]; then
    current=$(sha256sum "$NGINX_TEMPLATE" | cut -d' ' -f1)
    if [ ! -f "$NGINX_STAMP" ]; then
        echo "    ОШИБКА: нет подтверждения применённой конфигурации nginx ($NGINX_STAMP)."
        echo "    Сверьте /etc/nginx/sites-available/bratstvo с шаблоном, выполните"
        echo "    nginx -t && systemctl reload nginx, затем создайте stamp командой из README."
        exit 1
    elif [ "$current" != "$(cat "$NGINX_STAMP")" ]; then
        echo
        echo "    ОШИБКА: настройка nginx в проекте изменилась и ещё не применена."
        echo "    В системе её правил certbot (сертификаты, перенаправление на HTTPS),"
        echo "    и перезапись шаблоном снесла бы HTTPS. Перенесите правку руками:"
        echo "      /etc/nginx/sites-available/bratstvo"
        echo "    затем: nginx -t && systemctl reload nginx"
        echo "    После этого отметьте применённой:"
        echo "      sha256sum $NGINX_TEMPLATE | cut -d' ' -f1 > $NGINX_STAMP"
        echo
        exit 1
    fi
fi

[ "$units_changed" = "1" ] || echo "    описания служб не менялись"
