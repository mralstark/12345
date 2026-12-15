"""Read-only operational checks. Emit codes only, never URLs, tokens or PII."""
import argparse
import asyncio
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import tempfile
import time
from urllib.parse import urlsplit
from utils.bot_health import NOTIFIER_MAX_AGE, read_health, readiness_issues


API_PROBES = {"/healthz": "https-health", "/readyz": "https-readiness"}


def tls_context():
    context = ssl.create_default_context()
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


def health_url(url):
    connection = None
    try:
        parsed = urlsplit(url)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.port == 0
                or parsed.username is not None or parsed.password is not None
                or parsed.path not in API_PROBES or parsed.query or parsed.fragment):
            return False
        connection = http.client.HTTPSConnection(parsed.hostname, parsed.port or 443,
                                                timeout=8, context=tls_context())
        connection.request("GET", parsed.path)
        response = connection.getresponse()
        if response.status != 200:
            return False
        body = response.read(1025)
        return len(body) <= 1024 and json.loads(body) == {"status": "ok"}
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        if connection is not None:
            connection.close()


def api_issues(webapp_url):
    # Liveness can stay green while the API cannot read the encrypted database.
    origin = (webapp_url or "").rstrip("/")
    return [issue for path, issue in API_PROBES.items() if not health_url(origin + path)]


def certificate_days(hostname):
    with socket.create_connection((hostname, 443), timeout=5) as raw:
        with tls_context().wrap_socket(raw, server_hostname=hostname) as channel:
            return (ssl.cert_time_to_seconds(channel.getpeercert()["notAfter"]) - time.time()) / 86400


def backup_fresh(directory, now=None):
    now = time.time() if now is None else now
    files = [p for p in directory.glob("bratstvo-*.tar.gz.enc") if p.is_file() and not p.is_symlink()]
    if not files:
        return False
    newest = max(files, key=lambda p: p.stat().st_mtime)
    age = now - newest.stat().st_mtime
    return 0 <= age <= 36 * 3600 and Path(str(newest) + ".hmac").is_file()


def reminder_issues(queue):
    issues = []
    if queue["unknown"]:
        issues.append("reminder-outcome-unknown")
    if queue["expired"]:
        issues.append("reminder-lease-expired")
    if queue["failed"]:
        issues.append("reminder-delivery-failed")
    if queue["pending"] and queue["oldest_pending_seconds"] > NOTIFIER_MAX_AGE:
        issues.append("reminder-queue-overdue")
    return issues


async def database_health():
    """Measure live queue age even when the bot still polls but its worker stalls."""
    from sqlalchemy import text
    from database.db import async_session, engine
    failure = "database"
    try:
        async with asyncio.timeout(8), async_session() as session:
            if engine.dialect.name == "postgresql":
                await session.execute(text("SET TRANSACTION READ ONLY"))
            await session.execute(text("SELECT 1"))
            failure = "reminder-queue-unavailable"
            from services.reminder_delivery import reminder_metrics
            metrics = await reminder_metrics(session)
            # Only these counters may enter the operational state file.
            queue = {name: metrics[name] for name in
                     ("pending", "oldest_pending_seconds", "unknown", "expired", "failed")}
            if any(type(value) is not int or value < 0 for value in queue.values()):
                return [failure], None
            return reminder_issues(queue), queue
    except Exception:
        return [failure], None
    finally:
        await engine.dispose()


async def database_available():
    issues, _ = await database_health()
    return "database" not in issues


async def telegram_available():
    from utils.notify import get_notifier_bot, close_notifier_bot
    for attempt in range(3):
        try:
            bot = get_notifier_bot()
            if bot is not None and bool(await bot.get_me(request_timeout=8)):
                return True
        except Exception:
            pass
        finally:
            await close_notifier_bot()
        if attempt < 2:
            await asyncio.sleep(1)
    return False


def bot_readiness():
    from config import BOT_HEALTH_FILE
    try:
        import pwd
        result = subprocess.run(["systemctl", "show", "bratstvo-bot", "-p", "MainPID",
                                 "-p", "InvocationID", "-p", "User"],
                                capture_output=True, text=True, timeout=5, check=True)
        properties = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
        uid = pwd.getpwnam(properties["User"]).pw_uid
        data = read_health(BOT_HEALTH_FILE, int(properties["MainPID"]), properties["InvocationID"], uid)
        return readiness_issues(data)
    except (OSError, ValueError, KeyError, ImportError, subprocess.SubprocessError):
        return ["bot-state-unavailable"]


def collect(backup_dir):
    return collect_report(backup_dir)[0]


def collect_report(backup_dir):
    from config import BASE_DIR, STORAGE_DIR, WEBAPP_URL, validate_security_config
    issues = []
    try:
        validate_security_config()
    except (ValueError, RuntimeError):
        issues.append("configuration")
    for unit in ("bratstvo-api", "bratstvo-bot", "nginx", "postgresql"):
        if subprocess.run(["systemctl", "is-active", "--quiet", unit], timeout=5).returncode:
            issues.append("service:" + unit)
    issues.extend(api_issues(WEBAPP_URL))
    try:
        if certificate_days(urlsplit(WEBAPP_URL).hostname) < 21:
            issues.append("tls-expiry")
    except (OSError, ValueError, KeyError, TypeError):
        issues.append("tls-validation")
    database_issues, queue = asyncio.run(database_health())
    issues.extend(database_issues)
    # getMe succeeding does not prove the main process can receive updates.
    issues.extend(bot_readiness())
    usage = shutil.disk_usage(STORAGE_DIR)
    if usage.free < max(512 * 1024 * 1024, usage.total * 0.05):
        issues.append("disk-space")
    if not backup_fresh(backup_dir):
        issues.append("backup-age-or-authentication")
    backup_result = subprocess.run(["systemctl", "show", "bratstvo-backup.service", "-p", "Result", "--value"],
                                   capture_output=True, text=True, timeout=5)
    if backup_result.returncode or backup_result.stdout.strip() != "success":
        issues.append("backup-service")
    env = BASE_DIR / ".env"
    if env.is_symlink() or env.stat().st_uid != 0 or env.stat().st_mode & 0o027:
        issues.append("environment-permissions")
    if Path("/var/run/reboot-required").exists():
        issues.append("security-reboot-required")
    sync = subprocess.run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"],
                          capture_output=True, text=True, timeout=5)
    if sync.returncode or sync.stdout.strip() != "yes":
        issues.append("clock-synchronization")
    return sorted(issues), queue


def record_state(directory, issues, now=None, *, reminder_queue=None):
    now = time.time() if now is None else now
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.is_symlink() or (os.name == "posix" and directory.stat().st_mode & 0o077):
        raise ValueError("Operational state directory must be private")
    target = directory / "status.json"
    previous = {}
    if target.exists():
        try:
            previous = json.loads(target.read_text())
        except (ValueError, OSError):
            pass
    consecutive = previous.get("consecutive_failures", 0) + 1 if issues else 0
    changed = previous.get("issues") != issues
    result = {"checked_at": now, "issues": issues, "consecutive_failures": consecutive,
              "last_healthy_at": previous.get("last_healthy_at") if issues else now,
              "reminder_queue": reminder_queue}
    fd, name = tempfile.mkstemp(prefix=".status-", dir=directory)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(result, stream)
        os.replace(name, target)
    finally:
        Path(name).unlink(missing_ok=True)
    if changed or issues:
        print(json.dumps({"event": "operations-health", "checked_at": now, "issues": issues,
                          "consecutive_failures": consecutive, "last_healthy_at": result["last_healthy_at"]}))
    return result


if __name__ == "__main__":
    from utils.safe_logging import install_secret_redaction
    from config import OPERATIONS_ALERT_TELEGRAM_ID
    from services.operations_alerts import alert_health
    install_secret_redaction()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/bratstvo-monitor"))
    parser.add_argument("--backup-dir", type=Path, default=Path("/var/backups/bratstvo"))
    args = parser.parse_args()
    try:
        issues, queue = collect_report(args.backup_dir)
    except Exception:
        issues, queue = ["monitor-check-failed"], None
    result = record_state(args.state_dir, issues, reminder_queue=queue)
    asyncio.run(alert_health(args.state_dir, result, OPERATIONS_ALERT_TELEGRAM_ID))
    raise SystemExit(1 if result["issues"] else 0)
