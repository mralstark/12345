"""Run a command against an isolated loopback PostgreSQL cluster; never connects to an existing DB."""
import argparse
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", type=Path, help="directory containing initdb and pg_ctl")
    parser.add_argument("command", nargs=argparse.REMAINDER, help="-- then the test command")
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        parser.error("Provide a test command after --")
    root = args.bin or Path(shutil.which("pg_ctl") or "").parent
    suffix = ".exe" if os.name == "nt" else ""
    if not (root / ("initdb" + suffix)).is_file():
        parser.error("PostgreSQL binaries not found; supply --bin")
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("PG", "DATA_", "BOT_", "VK_")) and k not in
           {"DATABASE_URL", "SOURCE_DATABASE_URL", "CREDENTIALS_DIRECTORY", "DEV_TELEGRAM_ID"}}
    env.update(APP_ENV="test", PYTHON_DOTENV_DISABLED="1", PGHOST="127.0.0.1",
               PGUSER="cabinet_fixture", PGDATABASE="postgres", PGPASSWORD=secrets.token_hex(24))
    with tempfile.TemporaryDirectory(prefix="cabinet-pg-audit-") as name:
        work = Path(name)
        data = work / "pgdata"
        password = work / "init.pw"
        with os.fdopen(os.open(password, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
            stream.write(env["PGPASSWORD"] + "\n")
        def pg(tool, *argv, **kw):
            return subprocess.run([str(root / (tool + suffix)), *argv], env=env, check=True, **kw)
        try:
            pg("initdb", "-D", data, "-U", env["PGUSER"], "--pwfile", password,
               "--auth=scram-sha-256", "--encoding=UTF8", "--no-locale", stdout=subprocess.DEVNULL)
        finally:
            password.unlink(missing_ok=True)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env["PGPORT"] = str(port)
        # TCP only, except on Unix where the private temp directory also owns the socket.
        options = f"-h 127.0.0.1 -p {port} -c shared_buffers=12MB -c max_connections=16"
        if os.name != "nt":
            options += f" -k '{work}'"
        pg("pg_ctl", "-D", data, "-l", work/"server.log", "-o", options, "-w", "start")
        try:
            pg("createdb", "cabinet_rebuild_test")
            env["PGDATABASE"] = "cabinet_rebuild_test"
            env["DATABASE_URL"] = (f"postgresql+asyncpg://{env['PGUSER']}:{env['PGPASSWORD']}"
                                   f"@127.0.0.1:{port}/cabinet_rebuild_test")
            env["CABINET_TEST_PG_BIN"] = str(root.resolve())
            env["CABINET_TEST_PG_WORK"] = str(work.resolve())
            env["STORAGE_DIR"] = str(work / "private")
            env["DATA_ENCRYPTION_KEY_FILE"] = str(work / "owner" / "test-key.json")
            env["BOT_TOKEN"] = ""
            env["MEDIA_SIGNING_KEY"] = secrets.token_hex(32)
            pg("psql", "-XAtc", "select version()")
            subprocess.run([sys.executable, "-m", "scripts.data_encryption", "generate-key",
                            "--output", env["DATA_ENCRYPTION_KEY_FILE"]], check=True, env=env)
            result = subprocess.run(command, env=env)
        finally:
            pg("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")
        return result.returncode


if __name__ == "__main__":
    sys.exit(main())
