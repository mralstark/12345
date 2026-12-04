"""Rehearse the same switch, HTTP gate and restoration as activate_release, without systemd or SSH."""

import argparse
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import platform
import sqlite3
import subprocess
import tempfile
import time
from unittest.mock import patch
import venv

from deploy.release_bundle import RUNTIME, check_active, move, restore, switch, verify_http

SERVER = """from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
import json,sys,sysconfig
from pathlib import Path
import revision
class API(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_GET(self):
        body,status=({"ok":True},200)
        if self.path=="/readyz":
            valid=revision.TAG==Path(sysconfig.get_paths()["purelib"],"release-tag").read_text() and not Path("reject").exists()
            body,status=({"status":"ok" if valid else "unavailable"},200 if valid else 503)
        elif self.path=="/api/me": body,status=({"detail":"login"},401)
        elif self.path=="/webapp-version": body={"version":Path("webapp/version").read_text()}
        else: body,status=({},404)
        self.send_response(status);self.end_headers();self.wfile.write(json.dumps(body).encode())
s=ThreadingHTTPServer(("127.0.0.1",0),API);Path(sys.argv[1]).write_text(str(s.server_port));s.serve_forever()
"""


def create_source(path, tag):
    path.mkdir(parents=True, exist_ok=True)
    for name in RUNTIME:
        target = path / name
        if "." in name:
            target.write_text(tag)
        else:
            target.mkdir()
    (path / "api/revision.py").write_text("TAG=" + repr(tag))
    (path / "api/server.py").write_text(SERVER)
    (path / "webapp/version").write_text(tag)


def executable(env):
    return env / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def create_env(path, tag):
    venv.EnvBuilder(with_pip=False, symlinks=os.name != "nt").create(path)
    subprocess.run(
        [
            str(executable(path)),
            "-c",
            "import sys,sysconfig;from pathlib import Path;Path(sysconfig.get_paths()['purelib'],'release-tag').write_text(sys.argv[1])",
            tag,
        ],
        check=True,
    )


@contextmanager
def serve(app, tmp):
    portfile = tmp / "server-port"
    portfile.unlink(missing_ok=True)
    with subprocess.Popen(
        [str(executable(app / ".venv")), "-B", str(app / "api/server.py"), str(portfile)],
        cwd=app,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as proc:
        try:
            for _ in range(120):
                if portfile.exists() and portfile.read_text().isdigit():
                    break
                if proc.poll() is not None:
                    raise RuntimeError("Rehearsal server failed to start")
                time.sleep(0.05)
            yield int(portfile.read_text())
        finally:
            proc.terminate()
            proc.wait(timeout=8)


def rehearse(root):
    app = root / "cabinet"
    set_b = root / "release-b"
    set_c = root / "release-c"
    create_source(app, "A")
    create_env(app / ".venv", "A")
    (app / ".env").write_text("synthetic configuration")
    with closing(sqlite3.connect(app / "records.sqlite")) as db, db:
        db.execute("CREATE TABLE edits(id INTEGER PRIMARY KEY, label TEXT)")
        db.execute("INSERT INTO edits(label) VALUES ('before switch')")
    for target, tag in [(set_b, "B"), (set_c, "C")]:
        create_source(target / "source", tag)
        create_env(target / "env", tag)
    with serve(app, root) as port:
        assert verify_http("localhost", port, 1)["version"] == "A"
    switch(app, set_b)
    with serve(app, root) as port:
        assert verify_http("localhost", port, 1, expected_version="B")["version"] == "B"
        try:
            verify_http("localhost", port, 1, expected_version="C")
        except RuntimeError as err:
            assert "Unexpected client release" in str(err)
        else:
            raise AssertionError("Mismatched Web client passed the release gate")
    with closing(sqlite3.connect(app / "records.sqlite")) as db, db:
        db.execute("INSERT INTO edits(label) VALUES ('accepted after switch')")
    switch(app, set_c)
    try:
        check_active(app, set_b)
    except RuntimeError as err:
        assert "not the active bundle" in str(err)
    else:
        raise AssertionError("Outdated bundle accepted for rollback")
    (app / "reject").touch()
    try:
        with serve(app, root) as port:
            try:
                verify_http("localhost", port, 1)
            except RuntimeError as err:
                assert "Readiness" in str(err)
            else:
                raise AssertionError("Rejected candidate passed the release gate")
    finally:
        (app / "reject").unlink()
        restore(app, set_c)
        restore(app, set_c)
    with serve(app, root) as port:
        version = verify_http("localhost", port, 1)["version"]
        assert version == "B"
    # B was successful and has acknowledged a write. Exercise a later explicit
    # rollback as well as C's automatic rollback during a failed installation.
    check_active(app, set_b)

    def interrupt_after_detaching(source, target):
        move(source, target)
        if source == app / ".venv":
            raise InterruptedError("synthetic interruption")

    with patch("deploy.release_bundle.move", side_effect=interrupt_after_detaching):
        try:
            restore(app, set_b)
        except InterruptedError:
            assert not (app / ".venv").exists()
        else:
            raise AssertionError("Rehearsal did not interrupt the rollback")
    restore(app, set_b)
    with serve(app, root) as port:
        assert verify_http("localhost", port, 1, expected_version="A")["version"] == "A"
    assert (app / ".env").read_text() == "synthetic configuration"
    with closing(sqlite3.connect(app / "records.sqlite")) as db, db:
        assert [x[0] for x in db.execute("SELECT label FROM edits ORDER BY id")] == [
            "before switch",
            "accepted after switch",
        ]
    return {
        "os": platform.system(),
        "new_release_ready": True,
        "candidate_rejected": True,
        "restored_reader_ready": True,
        "restored_version": version,
        "rollback_of_active_release": "A",
        "outdated_bundle_rejected": True,
        "interrupted_rollback_resumed": True,
        "writes_preserved": 2,
        "double_restore_safe": True,
        "config_preserved": True,
        "scope": "real venv, filesystem and loopback HTTP; synthetic application; no system services",
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="cabinet-switch-") as directory:
        result = rehearse(Path(directory).resolve())
    report = json.dumps(result, indent=2) + "\n"
    print(report)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(report, encoding="utf-8")
