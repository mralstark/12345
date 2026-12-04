"""Reversible switch of the exact application paths served by systemd."""

import argparse
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import ssl
import time


RUNTIME = (
    "api",
    "database",
    "deploy",
    "handlers",
    "keyboards",
    "landing",
    "scripts",
    "services",
    "utils",
    "webapp",
    "bot.py",
    "config.py",
    "requirements.lock",
    "requirements.txt",
)


def present(path):
    return path.exists() or path.is_symlink()


def sync_folder(path):
    if os.name == "posix":
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def record(path, value):
    tmp = path.with_suffix(".writing")
    with tmp.open("w", encoding="utf-8") as file:
        json.dump(value, file)
        file.flush()
        os.fsync(file.fileno())
    os.replace(tmp, path)
    sync_folder(path.parent)


def move(source, dest):
    if present(dest):
        raise RuntimeError(f"Destination is already occupied: {dest.name}")
    source.rename(dest)
    sync_folder(source.parent)
    sync_folder(dest.parent)


def switch(app, bundle):
    manifest = bundle / "switch-journal.json"
    if manifest.exists():
        raise RuntimeError("The bundle has already entered a switch")
    previous, rejected = bundle / "previous", bundle / "rejected"
    previous.mkdir(exist_ok=True)
    rejected.mkdir(exist_ok=True)
    if any(previous.iterdir()) or any(rejected.iterdir()):
        raise RuntimeError("The rollback directories must be empty")
    if (
        any(not (bundle / "source" / name).exists() for name in RUNTIME)
        or not (bundle / "env").is_dir()
    ):
        raise RuntimeError("Candidate code or environment is incomplete")
    entries = {name: present(app / name) for name in (*RUNTIME, ".venv")}
    record(manifest, {"phase": "switching", "original": entries})
    for name, existed in entries.items():
        if existed:
            move(app / name, previous / name)
        if name == ".venv":
            try:
                (app / name).symlink_to(bundle / "env", target_is_directory=True)
            except OSError as err:
                if os.name != "nt" or err.winerror != 1314:
                    raise
                import _winapi

                _winapi.CreateJunction(str(bundle / "env"), str(app / name))
            sync_folder(app)
        else:
            move(bundle / "source" / name, app / name)
    record(manifest, {"phase": "switched", "original": entries})


def restore(app, bundle):
    path = bundle / "switch-journal.json"
    if not path.exists():
        return  # the candidate never entered the switch
    state = json.loads(path.read_text(encoding="utf-8"))
    entries = state["original"]
    if list(entries) != [*RUNTIME, ".venv"] or any(type(v) is not bool for v in entries.values()):
        raise RuntimeError("Invalid rollback journal")
    if state["phase"] == "restored":
        return
    for name, existed in reversed(entries.items()):
        current, old, rejected = app / name, bundle / "previous" / name, bundle / "rejected" / name
        if existed and not present(old):
            if not present(current):
                raise RuntimeError(f"Original is missing: {name}")
            continue  # never moved, or already restored in an interrupted rollback
        if present(current):
            move(current, rejected)
        if existed:
            move(old, current)
    record(path, {"phase": "restored", "original": entries})


def check_active(app, bundle):
    """A later successful release must never be replaced by an older bundle's rollback."""
    state = json.loads((bundle / "switch-journal.json").read_text(encoding="utf-8"))
    if state["phase"] != "switched" or not (app / ".venv").samefile(bundle / "env"):
        raise RuntimeError("The selected release is not the active bundle")


def probe_tls_context():
    context = ssl.create_default_context()
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


def verify_http(host, port, attempts=8, expected_version=None, *, tls_context=None):
    """Connect only to loopback. HTTPS uses the real cabinet hostname for SNI and verification."""
    if tls_context is not None and (
        tls_context.minimum_version < ssl.TLSVersion.TLSv1_2
        or tls_context.verify_mode != ssl.CERT_REQUIRED
        or not tls_context.check_hostname
    ):
        raise ValueError("The release probe requires TLS 1.2+, certificate and hostname verification")

    def get(path):
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=4)) as conn:
            if tls_context is not None:
                conn.connect()
                conn.sock = tls_context.wrap_socket(conn.sock, server_hostname=host)
            conn.request("GET", path, headers={"Host": host})
            with conn.getresponse() as response:
                if response.status != 200:
                    return response.status, {}
                body = response.read(32769)
                if len(body) > 32768:
                    raise ValueError("Unexpected readiness response size")
                return response.status, json.loads(body)

    for attempt in range(attempts):
        try:
            status, ready = get("/readyz")
            if status == 200 and ready.get("status") == "ok":
                break
        except ssl.SSLCertVerificationError as error:
            raise RuntimeError("HTTPS certificate did not validate for the cabinet domain") from error
        except (ValueError, OSError, http.client.HTTPException):
            pass
        if attempt + 1 == attempts:
            raise RuntimeError("Readiness gate failed")
        time.sleep(1)
    if get("/api/me")[0] not in {401, 403}:
        raise RuntimeError("Cabinet authentication gate failed")
    status, data = get("/webapp-version")
    if status != 200 or not data.get("version"):
        raise RuntimeError("Web asset version gate failed")
    if expected_version is not None and str(data["version"]) != str(expected_version):
        raise RuntimeError("Unexpected client release version")
    return data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    for command in ("switch", "restore", "check-active"):
        p = sub.add_parser(command)
        p.add_argument("app", type=Path)
        p.add_argument("bundle", type=Path)
    p = sub.add_parser("probe")
    p.add_argument("host")
    p.add_argument("port", type=int)
    p.add_argument("--version")
    p.add_argument("--tls-port", type=int, help="also verify the Nginx HTTPS virtual host on loopback")
    sub.add_parser("paths")
    args = parser.parse_args()
    if args.action == "paths":
        print("\n".join(RUNTIME))
    elif args.action == "probe":
        result = verify_http(args.host, args.port, expected_version=args.version)
        if args.tls_port:
            result = verify_http(
                args.host, args.tls_port, expected_version=result["version"],
                tls_context=probe_tls_context(),
            )
        print(json.dumps(result))
    else:
        {"switch": switch, "restore": restore, "check-active": check_active}[args.action](
            args.app.resolve(), args.bundle.resolve()
        )
