"""Package an immutable Git revision for initial installation or a recoverable VPS upgrade."""

import argparse
import hashlib
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tarfile
import tempfile

if __package__:
    from .release_bundle import RUNTIME
else:
    from release_bundle import RUNTIME

ROOT = Path(__file__).resolve().parent.parent


def pack(root, archive):
    status = subprocess.run(
        ["git", "status", "--porcelain"], cwd=root, check=True, capture_output=True
    )
    if status.stdout:
        raise SystemExit("Сначала закоммитьте изменения проекта")
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
    with archive.open("wb") as stream:
        subprocess.run(
            [
                "git",
                "-c",
                "core.autocrlf=false",
                "-c",
                "core.eol=lf",
                "archive",
                "--format=tar.gz",
                sha,
                "--",
                *RUNTIME,
            ],
            cwd=root,
            check=True,
            stdout=stream,
        )
    with tarfile.open(archive, "r:gz") as source:
        present = set()
        for member in source:
            path = Path(member.name)
            if (
                not path.parts
                or path.parts[0] not in RUNTIME
                or path.is_absolute()
                or ".." in path.parts
                or not (member.isdir() or member.isfile())
                or any(p.startswith(".env") for p in path.parts)
                or path.suffix.lower() in {".db", ".key", ".pem", ".p12", ".pyc"}
            ):
                raise ValueError(f"Unexpected release member: {member.name}")
            present.add(path.parts[0])
        if present != set(RUNTIME):
            raise ValueError("Incomplete runtime in this Git revision")
        entrypoints = {
            name: source.extractfile("deploy/" + name).read()
            for name in ("bootstrap_release.sh", "activate_release.sh")
        }
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return sha, digest, entrypoints


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("server")
    parser.add_argument("--port", type=int, default=22)
    parser.add_argument("--app-dir", default="/opt/bratstvo")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--bootstrap", action="store_true")
    parser.add_argument("--email", default="")
    parser.add_argument("--domain", default="")
    args = parser.parse_args()
    if (
        not re.fullmatch(r"(?:[A-Za-z0-9][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*", args.server)
        or ".." in args.server
        or not 1 <= args.port <= 65535
        or args.app_dir != "/opt/bratstvo"
    ):
        parser.error(
            "Use a valid SSH host/port and /opt/bratstvo, the directory of the systemd units"
        )
    if args.bootstrap and not re.fullmatch(
        r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}", args.email
    ):
        parser.error("Initial installation needs --email for certificate renewal")
    if args.domain and not re.fullmatch(
        r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,63}", args.domain
    ):
        parser.error("Invalid domain")
    with tempfile.TemporaryDirectory(prefix="bratstvo-update-") as directory:
        archive = Path(directory) / "code.tar.gz"
        sha, checksum, scripts = pack(ROOT, archive)
        print(f"Release {sha} sha256={checksum}", flush=True)
        if args.dry_run:
            return
        target = f".cache/bratstvo-deploy/code-{checksum}.tar.gz"
        ssh = ["ssh", "-p", str(args.port), args.server]
        subprocess.run(
            ssh
            + ["umask 077; mkdir -p .cache/bratstvo-deploy && chmod 700 .cache/bratstvo-deploy"],
            check=True,
        )
        subprocess.run(
            ["scp", "-P", str(args.port), str(archive), f"{args.server}:{target}"], check=True
        )
        sudo = "" if args.server.startswith("root@") else "sudo -n "
        remote = sudo + 'bash -s -- /opt/bratstvo "$PWD"/' + target + " " + checksum
        name = "activate_release.sh"
        if args.bootstrap:
            name = "bootstrap_release.sh"
            remote += " " + shlex.quote(args.email) + " " + shlex.quote(args.domain)
        result = subprocess.run(ssh + [remote], input=scripts[name])
        if result.returncode:
            sys.exit(result.returncode)
        subprocess.run(ssh + ["unlink " + target], check=True)


if __name__ == "__main__":
    main()
