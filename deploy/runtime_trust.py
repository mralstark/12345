"""Reject mutable runtimes before root runs the old backup or retains a rollback."""

import os
from pathlib import Path
import re
import stat
import sys


def owned_entry(path, *, owner=0, allow_link=False):
    info = path.lstat()
    link = stat.S_ISLNK(info.st_mode)
    if info.st_uid != owner or (link and not allow_link) or (not link and info.st_mode & 0o022):
        raise ValueError(f"Untrusted runtime permissions: {path}")
    return info


def read_link(path):
    target = Path(os.readlink(path))
    if ".." in target.parts:
        raise ValueError(f"Unexpected parent traversal in the existing runtime link: {path}")
    return path.parent / target


def check_virtualenv_link(path, environment, owner):
    target = read_link(path)
    if path == environment / "lib64" and target == environment / "lib":
        owned_entry(target, owner=owner)
        return
    system_bin = Path("/usr/bin")
    # A standard venv symlinks python and python3 to one of its other launchers,
    # or directly to the distro's installed Python.
    launchers = (environment / "bin", system_bin)
    visited = {path}
    owned_entry(system_bin)
    while target.parent in launchers and re.fullmatch(r"python3?(?:\.\d+)?", target.name):
        if target in visited:
            break
        visited.add(target)
        info = owned_entry(target, owner=0 if target.parent == system_bin else owner, allow_link=True)
        if not stat.S_ISLNK(info.st_mode):
            if stat.S_ISREG(info.st_mode) and info.st_mode & 0o111:
                return
            break
        target = read_link(target)
    raise ValueError(f"Unexpected executable link in the existing runtime: {path}")


def verify_runtime(app, releases, names, *, owner=0):
    for path in (app.parent, app, app / ".env"):
        owned_entry(path, owner=owner)

    environment = app / ".venv"
    if stat.S_ISLNK(owned_entry(environment, owner=owner, allow_link=True).st_mode):
        target = read_link(environment)
        if target.name != "env" or target.parent.parent != releases or not target.parent.name.startswith("release-"):
            raise ValueError("The existing virtual environment is not a versioned release")
        owned_entry(releases, owner=owner)
        owned_entry(target.parent, owner=owner)
        environment = target

    remaining = [(environment, True)]
    remaining.extend((app / name, False) for name in names if os.path.lexists(app / name))
    while remaining:
        path, in_venv = remaining.pop()
        link_allowed = in_venv and path != environment and (
            path == environment / "lib64" or path.parent == environment / "bin"
        )
        mode = owned_entry(path, owner=owner, allow_link=link_allowed).st_mode
        if stat.S_ISLNK(mode):
            check_virtualenv_link(path, environment, owner)
        elif stat.S_ISDIR(mode):
            remaining.extend((entry, in_venv) for entry in path.iterdir())
        elif not stat.S_ISREG(mode):
            raise ValueError(f"Unexpected type in the existing runtime: {path}")


if __name__ == "__main__":
    try:
        verify_runtime(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3:])
    except (OSError, ValueError) as error:
        raise SystemExit(f"Existing runtime verification failed. Prepare a trusted runtime first. {error}") from None
