"""Apply known upload/comment updates, preserving Certbot TLS.

Unknown template drift is deliberately left to sync_units.sh's existing guard.
"""
import hashlib
from itertools import product
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys

OLD = "location ~ ^/api/(documents|news|profile/me/avatar)$ {"
NEW = "location ~ ^/api/(documents|news|profile/me/avatar|news/articles/[1-9][0-9]*/photos)$ {"
OLD_COMMENT = "включён только для трёх маршрутов, которые действительно принимают файлы."
NEW_COMMENT = "включён только для маршрутов, которые действительно принимают файлы."
OLD_FRAME_COMMENT = "# Mini App внутри Telegram — отдельный WebView; фрейминг разрешён только Telegram."
NEW_FRAME_COMMENT = ("# Встраивание в Telegram/VK ограничивает CSP приложения (api/main.py).\n"
                     "    # Не добавляйте X-Frame-Options: DENY/SAMEORIGIN поверх этого списка.")
OLD_ACCESS_LOG = '                    \'"$http_referer" "$http_user_agent"\';'
NEW_ACCESS_LOG = "                    '$request_time';"
OLD_NOSNIFF = "    add_header X-Content-Type-Options nosniff always;"
PROXY_HEADERS = ("    proxy_hide_header X-Content-Type-Options;\n"
                 "    proxy_hide_header Referrer-Policy;\n" + OLD_NOSNIFF)
OLD_BODY_TIMEOUT = "    client_body_timeout 15s;"
PRIVATE_PROXY_BUFFERS = ("    # Private uploads and downloads must not be spooled to Nginx disk files.\n"
                         "    proxy_http_version 1.1;\n"
                         "    proxy_request_buffering off;\n"
                         "    proxy_buffering off;\n" + OLD_BODY_TIMEOUT)


OLD_POLICY = '    add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;'
_MESSAGING_SHA = "7700eadbafbca7a24957be7d787282bffd60a74588126be7d9eae763468b32ba"


def migrated_config(template, stamp, installed):
    existing = _migrate_legacy_features(template, stamp, installed)
    if existing is not None:
        return existing
    block = re.search(r"(?ms)^    # BEGIN private messaging\n.*?^    # END private messaging$",template)
    if not block or hashlib.sha256(block[0].encode()).hexdigest() != _MESSAGING_SHA:
        return None
    previous = template[:block.start()] + OLD_POLICY + template[block.end():]
    if hashlib.sha256(previous.encode()).hexdigest() == stamp.strip():
        candidate = installed
    else:
        candidate = _migrate_legacy_features(previous, stamp, installed)
    if not candidate or candidate.count(OLD_POLICY) != 1 or "# BEGIN private messaging" in candidate:
        return None
    ports = set(re.findall(r"^\s*proxy_pass http://127\.0\.0\.1:(__PORT__|[0-9]{1,5});\s*$",candidate,re.M))
    if len(ports) != 1:
        return None
    port = ports.pop()
    if port != "__PORT__" and not 1<=int(port)<=65535:
        return None
    return candidate.replace(OLD_POLICY, block[0].replace("__PORT__",port))


def _migrate_legacy_features(template, stamp, installed):
    if template.count(NEW) != 1:
        return None
    features = [((OLD, NEW), (OLD_COMMENT, NEW_COMMENT)),
                ((OLD_FRAME_COMMENT, NEW_FRAME_COMMENT),), ((OLD_ACCESS_LOG, NEW_ACCESS_LOG),),
                ((OLD_NOSNIFF, PROXY_HEADERS),), ((OLD_BODY_TIMEOUT, PRIVATE_PROXY_BUFFERS),)]
    # Enumerate exact known predecessors only. Changes to limits/TLS or any
    # other template bytes still invalidate the saved hash and block deployment.
    for mask in product((False, True), repeat=len(features)):
        if not any(mask):
            continue
        pairs = [pair for enabled, feature in zip(mask, features) if enabled for pair in feature]
        if any(template.count(new) != 1 for old, new in pairs):
            continue
        previous = template
        for old, new in pairs:
            previous = previous.replace(new, old)
        if hashlib.sha256(previous.encode()).hexdigest() != stamp.strip():
            continue
        if any(installed.count(old) != 1 for old, new in pairs):
            return None
        if (OLD_NOSNIFF, PROXY_HEADERS) in pairs and "proxy_hide_header" in installed:
            return None
        if (OLD_BODY_TIMEOUT, PRIVATE_PROXY_BUFFERS) in pairs and (
            PRIVATE_PROXY_BUFFERS in installed
            or re.search(r"(?m)^\s*proxy_(?:request_)?buffering\s+on\s*;", installed)
        ):
            return None
        candidate = installed
        for old, new in pairs:
            candidate = candidate.replace(old, new)
        return candidate
    return None


def replace_file(path, content):
    temporary = path.with_name(path.name + ".article-upload.tmp")
    try:
        temporary.write_text(content, encoding="utf-8")
        shutil.copymode(path, temporary)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def migrate(template_path, stamp_path, config_path, run=subprocess.run):
    if not all(p.is_file() for p in (template_path, stamp_path, config_path)):
        return False
    template = template_path.read_text(encoding="utf-8")
    original = config_path.read_text(encoding="utf-8")
    candidate = migrated_config(template, stamp_path.read_text(), original)
    if candidate is None:
        return False
    # Keep a recoverable copy, including the host's certificate directives.
    shutil.copy2(config_path, config_path.with_name(config_path.name + ".before-article-uploads"))
    try:
        replace_file(config_path, candidate)
        run(["nginx", "-t"], check=True)
        run(["systemctl", "reload", "nginx"], check=True)
    except BaseException:
        replace_file(config_path, original)
        run(["nginx", "-t"], check=True)
        run(["systemctl", "reload", "nginx"], check=True)
        raise
    replace_file(stamp_path, hashlib.sha256(template.encode()).hexdigest() + "\n")
    print("    nginx: known template update applied; TLS configuration preserved")
    return True


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: migrate_nginx_article_uploads.py TEMPLATE STAMP INSTALLED_CONFIG")
    migrate(*(Path(p) for p in sys.argv[1:]))
