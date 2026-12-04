"""Prepare a fresh Ubuntu installation. Owner inputs live in /run, not in the release tree."""

import argparse
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

from dotenv import dotenv_values

OWNER_INPUT = Path("/run/bratstvo-bootstrap/runtime.env")
KEY = Path("/run/bratstvo-keys/data-keyring.json")


def protected_input(path):
    stat = path.lstat()
    if not path.is_file() or path.is_symlink() or stat.st_uid != 0 or stat.st_mode & 0o077:
        raise SystemExit(
            "Protect /run/bratstvo-bootstrap/runtime.env with root ownership and mode 0600"
        )


def new_config(app, domain, port):
    env_file = app / ".env"
    if env_file.exists():
        if not dotenv_values(env_file).get("DATA_RUNTIME_CIPHERTEXT"):
            raise SystemExit(
                "Existing unsealed .env requires the documented seal-runtime migration. Existing credentials were preserved."
            )
        return
    OWNER_INPUT.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not OWNER_INPUT.exists():
        fd = os.open(OWNER_INPUT, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write("BOT_TOKEN=\nSUPERUSER_TELEGRAM_IDS=\n")
    protected_input(OWNER_INPUT)
    data = dotenv_values(OWNER_INPUT, interpolate=False)
    if not KEY.is_file() or not data.get("BOT_TOKEN"):
        raise SystemExit(
            "Provision the owner-held data key in /run/bratstvo-keys/data-keyring.json (root:root, 0600); "
            "use sudoedit /run/bratstvo-bootstrap/runtime.env for the bot token and initial administrators. "
            "Then repeat setup_server.sh with the same domain and email."
        )
    names = {
        "BOT_TOKEN",
        "SUPERUSER_TELEGRAM_IDS",
        "AUTO_FEDERAL_TELEGRAM_IDS",
        "BOT_PROXY_URL",
        "VK_MINI_APP_SECRET",
        "VK_MINI_APP_ID",
        "PRIMARY_REVIEWER_FULL_NAME",
        "OPERATIONS_ALERT_TELEGRAM_ID",
    }
    if (
        not set(data) <= names
        or (data.get("VK_MINI_APP_ID") and not str(data["VK_MINI_APP_ID"]).isascii())
        or (data.get("VK_MINI_APP_ID") and not str(data["VK_MINI_APP_ID"]).isdigit())
    ):
        raise SystemExit("Unsupported initial configuration fields")
    safe_env = {
        k: v for k, v in os.environ.items() if k in {"HOME", "PATH", "LANG", "LC_ALL", "SYSTEMROOT"}
    }
    safe_env.update({k: v for k, v in data.items() if v})
    safe_env.update(
        DATA_ENCRYPTION_KEY_FILE=str(KEY),
        MEDIA_SIGNING_KEY=secrets.token_urlsafe(40),
        DATABASE_URL=f"postgresql+asyncpg://bratstvo:{secrets.token_hex(32)}@localhost:5432/bratstvo",
    )
    with tempfile.TemporaryDirectory(dir=OWNER_INPUT.parent) as tmp:
        fields = {}
        for action, key in [
            ("seal-runtime", "DATA_RUNTIME_CIPHERTEXT"),
            ("seal-bootstrap", "DATA_BOOTSTRAP_CIPHERTEXT"),
        ]:
            output = Path(tmp) / action
            subprocess.run(
                [sys.executable, "-m", "scripts.data_encryption", action, "--output", str(output)],
                cwd=app,
                env=safe_env,
                check=True,
            )
            fields[key] = output.read_text(encoding="ascii")
        fields.update(
            APP_ENV="production",
            MESSENGER_ENABLED="0",
            DATA_ENCRYPTION_KEY_FILE=str(KEY),
            WEBAPP_URL=f"https://{domain}",
            ALLOWED_HOSTS=domain,
            CORS_ALLOWED_ORIGINS="",
            APP_TIMEZONE="Europe/Moscow",
            STORAGE_DIR="/var/lib/bratstvo/storage",
            API_BASE_URL=f"http://127.0.0.1:{port}",
            DEV_TELEGRAM_ID="",
            REPORT_FONT_PATH="/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        )
        if data.get("VK_MINI_APP_ID"):
            fields["VK_MINI_APP_ID"] = data["VK_MINI_APP_ID"]
        fd, name = tempfile.mkstemp(prefix=".bootstrap-sealed-", dir=app)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as output:
                for k, v in fields.items():
                    output.write(f"{k}={v}\n")
                output.flush()
                os.fsync(output.fileno())
            os.replace(name, env_file)
        finally:
            Path(name).unlink(missing_ok=True)
    OWNER_INPUT.unlink()


def provision_postgres():
    from config import DATABASE_URL, validate_security_config

    validate_security_config()
    dsn = urlsplit(DATABASE_URL)
    if (
        dsn.scheme != "postgresql+asyncpg"
        or dsn.hostname not in {"localhost", "127.0.0.1"}
        or dsn.username != "bratstvo"
        or dsn.path != "/bratstvo"
        or dsn.port not in (None, 5432)
    ):
        raise SystemExit(
            "Prepared runtime needs a different DB. Provision and verify it through the recovery workflow."
        )
    psql = ["sudo", "-u", "postgres", "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1"]

    def query(statement):
        run = subprocess.run(psql, input=statement.encode(), capture_output=True)
        if run.returncode:
            raise SystemExit(
                "Unable to provision PostgreSQL. Existing roles and databases were preserved."
            )
        return run.stdout.strip()

    if not query("SELECT 1 FROM pg_roles WHERE rolname='bratstvo';"):
        if not re.fullmatch(r"[a-f0-9]{64}", dsn.password or ""):
            raise SystemExit("This restored credential needs owner-managed database provisioning.")
        query("CREATE ROLE bratstvo LOGIN PASSWORD '" + dsn.password + "';")
    if not query("SELECT 1 FROM pg_database WHERE datname='bratstvo';"):
        subprocess.run(
            ["sudo", "-u", "postgres", "createdb", "-O", "bratstvo", "bratstvo"], check=True
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("domain")
    parser.add_argument("port", type=int)
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9.-]+", args.domain) or not 1 <= args.port <= 65535:
        parser.error("Invalid domain or port")
    new_config(Path.cwd(), args.domain, args.port)
    provision_postgres()
