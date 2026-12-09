"""Verify clean bootstrap inputs and deployment archives without a host or real credentials."""

import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tarfile

import pytest

from deploy import initial_config, runtime_trust
from deploy.release_bundle import RUNTIME
from deploy.update_vps import pack
from scripts.data_encryption import generate_key

ROOT = Path(__file__).resolve().parents[1]


def test_fresh_configuration_seals_copies_and_can_resume(tmp_path, monkeypatch):
    app = tmp_path / "source"
    app.mkdir()
    key = tmp_path / "data-keyring.json"
    generate_key(key)
    owner_input = tmp_path / "owner" / "runtime.env"
    monkeypatch.setattr(initial_config, "KEY", key)
    monkeypatch.setattr(initial_config, "OWNER_INPUT", owner_input)
    # The unprivileged test substitutes only the OS-level root file ownership check.
    monkeypatch.setattr(initial_config, "protected_input", lambda file: None)
    with pytest.raises(SystemExit, match="sudoedit"):
        initial_config.new_config(app, "cabinet.invalid", 8123)
    assert owner_input.exists() and not (app / ".env").exists()
    owner_input.write_text(
        "BOT_TOKEN=1234:synthetic-token\nSUPERUSER_TELEGRAM_IDS=23456789\n", encoding="utf-8"
    )
    for folder in ("database", "scripts", "utils", "services"):
        shutil.copytree(
            ROOT / folder,
            app / folder,
            ignore=shutil.ignore_patterns("__pycache__", "browser-tests", "node_modules"),
        )
    shutil.copyfile(ROOT / "config.py", app / "config.py")
    initial_config.new_config(app, "cabinet.invalid", 8123)
    config = (app / ".env").read_text(encoding="utf-8")
    assert "synthetic-token" not in config and "23456789" not in config
    assert "DATA_RUNTIME_CIPHERTEXT=bdb1:" in config and "DATA_BOOTSTRAP_CIPHERTEXT=bdb1:" in config
    assert not owner_input.exists()
    env = {
        k: v
        for k, v in os.environ.items()
        if k in {"HOME", "PATH", "LANG", "SYSTEMROOT", "SystemRoot"}
    }
    subprocess.run(
        [
            sys.executable,
            "-c",
            "import config;config.validate_security_config();assert config.BOT_TOKEN.endswith('synthetic-token');"
            "assert 23456789 in config.SUPERUSER_TELEGRAM_IDS",
        ],
        check=True,
        cwd=app,
        env=env,
    )
    initial_config.new_config(app, "cabinet.invalid", 8123)
    assert (app / ".env").read_text(encoding="utf-8") == config


def test_archive_uses_exact_git_content_and_omits_local_data(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()

    def git(*args):
        return subprocess.check_output(
            ["git", "-c", "user.name=QA", "-c", "user.email=qa@invalid.test", *args], cwd=root
        )

    git("init", "--quiet")
    for item in RUNTIME:
        if "." in item:
            (root / item).write_text("fixture", encoding="utf-8")
        else:
            (root / item).mkdir()
            (root / item / "fixture").touch()
    for entry in ("activate_release.sh", "bootstrap_release.sh"):
        (root / "deploy" / entry).write_bytes(b"#!/bin/bash\nexit 0\n")
    (root / ".gitignore").write_text(".env\n", encoding="utf-8")
    (root / ".env").write_text("only-a-fixture", encoding="utf-8")
    git("add", ".")
    git("commit", "--quiet", "-m", "synthetic")
    path = tmp_path / "candidate.tar.gz"
    rev, digest, entries = pack(root, path)
    assert rev == git("rev-parse", "HEAD").decode().strip() and len(digest) == 64
    with tarfile.open(path) as archive:
        assert not any(".env" in name for name in archive.getnames())
        assert (
            archive.extractfile("deploy/activate_release.sh").read()
            == entries["activate_release.sh"]
        )
    (root / "config.py").write_text("uncommitted", encoding="utf-8")
    with pytest.raises(SystemExit, match="изменения"):
        pack(root, path)


@pytest.mark.parametrize("foreign_uid,writable_by_group", [(True, False), (False, True)])
def test_root_backup_refuses_mutable_previous_runtime(tmp_path, monkeypatch, foreign_uid, writable_by_group):
    app = tmp_path / "app"
    (app / ".venv").mkdir(parents=True)
    (app / ".env").touch()
    runtime = app / "deploy"
    runtime.mkdir()
    script = runtime / "backup.sh"
    script.touch()
    original_lstat = Path.lstat

    def platform_permissions(path):
        result = original_lstat(path)
        if not path.is_relative_to(tmp_path):
            return result
        fields = list(result)
        fields[0] = stat.S_IFMT(result.st_mode) | (0o755 if stat.S_ISDIR(result.st_mode) else 0o644)
        fields[4] = int(path == script and foreign_uid)
        if path == script and writable_by_group:
            fields[0] |= 0o020
        return os.stat_result(fields)

    monkeypatch.setattr(Path, "lstat", platform_permissions)
    with pytest.raises(ValueError, match="Untrusted runtime permissions: .*backup.sh"):
        runtime_trust.verify_runtime(app, tmp_path / "app-releases", ("deploy",))
