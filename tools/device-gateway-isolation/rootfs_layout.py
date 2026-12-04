"""Exact host backing-tree policy for a fresh registration sandbox.

This module never accepts a baseline learned from an existing tree. It creates
only a new root, preserves partial failures, and never manages services. Runtime
mount views are deliberately not treated as the host backing tree.
"""
import os as _rf_os
import stat as _rf_stat
from pathlib import PurePosixPath as _RfPath


class RootfsLayoutError(ValueError):
    pass


def _rf_fail(code):
    raise RootfsLayoutError(code)


def _rf_specs(marker):
    if type(marker) is not bytes or not 0 < len(marker) <= 512:
        _rf_fail("ROOTFS_INVALID_MARKER")
    specs = {"": ("directory", 0o755, None)}
    for name in ("usr", "lib", "lib64", "etc", "proc", "dev", "tmp", "var",
                 "run", "root", "home", "registration-control", "registration-runtime",
                 "usr/bin", "usr/lib", "usr/lib64", "usr/sbin", "var/tmp"):
        specs[name] = ("directory", 0o755, None)
    specs["sys"] = ("directory", 0o555, None)
    specs["bin"] = ("symlink", 0o777, "usr/bin")
    specs["sbin"] = ("symlink", 0o777, "usr/sbin")
    specs["registration-control/relay.py"] = ("file", 0o644, b"")
    specs["etc/registration-sandbox-root"] = ("file", 0o644, marker)
    return specs


def _rf_flags():
    if not all(hasattr(_rf_os, key) for key in ("O_DIRECTORY", "O_NOFOLLOW", "O_CLOEXEC")):
        _rf_fail("ROOTFS_NOFOLLOW_UNAVAILABLE")
    return _rf_os.O_RDONLY | _rf_os.O_DIRECTORY | _rf_os.O_NOFOLLOW | _rf_os.O_CLOEXEC


_RF_STABLE = ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_nlink",
              "st_size", "st_mtime_ns", "st_ctime_ns")


def _rf_same(left, right):
    return all(getattr(left, key) == getattr(right, key) for key in _RF_STABLE)


def _rf_directory_info(info, mode):
    if (not _rf_stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_gid != 0
            or _rf_stat.S_IMODE(info.st_mode) != mode):
        _rf_fail("ROOTFS_DIRECTORY_METADATA")


def _rf_parent(root):
    raw = _rf_os.fspath(root)
    if (type(raw) is not str or not raw.startswith("/") or "\\" in raw
            or any(ord(c) < 32 or ord(c) == 127 for c in raw)):
        _rf_fail("ROOTFS_INVALID_PATH")
    path = _RfPath(raw)
    if str(path) != raw or len(path.parts) < 2 or ".." in path.parts:
        _rf_fail("ROOTFS_INVALID_PATH")
    fd = _rf_os.open("/", _rf_flags())
    try:
        opened_root = _rf_os.fstat(fd)
        if (not _rf_stat.S_ISDIR(opened_root.st_mode) or opened_root.st_uid != 0
                or opened_root.st_gid != 0 or opened_root.st_mode & 0o022):
            _rf_fail("ROOTFS_UNTRUSTED_PARENT")
        for name in path.parts[1:-1]:
            before = _rf_os.stat(name, dir_fd=fd, follow_symlinks=False)
            child = _rf_os.open(name, _rf_flags(), dir_fd=fd)
            try:
                after = _rf_os.fstat(child)
                if (not _rf_same(before, after) or not _rf_stat.S_ISDIR(after.st_mode)
                        or after.st_uid != 0 or after.st_gid != 0 or after.st_mode & 0o022):
                    _rf_fail("ROOTFS_UNTRUSTED_PARENT")
            except BaseException:
                _rf_os.close(child)
                raise
            _rf_os.close(fd)
            fd = child
        return fd, path.name
    except BaseException:
        _rf_os.close(fd)
        raise


def _rf_identity(info, kind, mode, target=None):
    value = {"kind": kind, "dev": info.st_dev, "ino": info.st_ino,
             "uid": info.st_uid, "gid": info.st_gid, "mode": mode,
             "nlink": info.st_nlink}
    if kind != "directory":
        value["size"] = info.st_size
    if kind == "symlink":
        value["target"] = target
    return value


def validate_rootfs_identity(value, marker):
    """Validate a registry record without touching a rootfs or checking time.

    This pure check is safe on the cleanup path when the tree is damaged,
    inaccessible, or absent. It never establishes the current tree's health.
    """
    specs = _rf_specs(marker)
    if (type(value) is not dict or set(value) != {"schema", "entries"}
            or value["schema"] != "registration-rootfs-identity-v2"
            or type(value["entries"]) is not dict or set(value["entries"]) != set(specs)):
        _rf_fail("ROOTFS_IDENTITY_SCHEMA")
    for name, (kind, mode, payload) in specs.items():
        item = value["entries"][name]
        keys = {"kind", "dev", "ino", "uid", "gid", "mode", "nlink"}
        if kind != "directory":
            keys.add("size")
        if kind == "symlink":
            keys.add("target")
        if type(item) is not dict or set(item) != keys or item["kind"] != kind:
            _rf_fail("ROOTFS_IDENTITY_SCHEMA")
        for key in ("dev", "ino", "uid", "gid", "mode", "nlink"):
            if type(item[key]) is not int or not 0 <= item[key] < 2 ** 64:
                _rf_fail("ROOTFS_IDENTITY_SCHEMA")
        if item["uid"] != 0 or item["gid"] != 0 or item["mode"] != mode or item["nlink"] < 1:
            _rf_fail("ROOTFS_IDENTITY_SCHEMA")
        if kind != "directory":
            size = len(payload) if kind == "file" else len(payload.encode("ascii"))
            if type(item["size"]) is not int or item["size"] != size or item["nlink"] != 1:
                _rf_fail("ROOTFS_IDENTITY_SCHEMA")
        if kind == "symlink" and item["target"] != payload:
            _rf_fail("ROOTFS_IDENTITY_SCHEMA")
    return value


def check_rootfs_layout(root, marker, expected_identity=None):
    """Check the exact host tree; optionally bind it to the staged identities."""
    specs = _rf_specs(marker)
    if expected_identity is not None:
        validate_rootfs_identity(expected_identity, marker)
    children = {name: set() for name, spec in specs.items() if spec[0] == "directory"}
    for name in specs:
        if name:
            parent, _, leaf = name.rpartition("/")
            children[parent].add(leaf)
    entries = {}

    def walk(fd, relative, before):
        mode = specs[relative][1]
        _rf_directory_info(before, mode)
        if set(_rf_os.listdir(fd)) != children[relative]:
            # Exact child sets also reject app, shadow, databases and system
            # sockets, before opening any unknown leaf or following a link.
            _rf_fail("ROOTFS_UNKNOWN_NODE")
        entries[relative] = _rf_identity(before, "directory", mode)
        for name in sorted(children[relative]):
            rel = name if not relative else relative + "/" + name
            kind, wanted_mode, payload = specs[rel]
            named = _rf_os.stat(name, dir_fd=fd, follow_symlinks=False)
            if kind == "directory":
                child = _rf_os.open(name, _rf_flags(), dir_fd=fd)
                try:
                    opened = _rf_os.fstat(child)
                    if not _rf_same(named, opened):
                        _rf_fail("ROOTFS_IDENTITY_RACED")
                    walk(child, rel, opened)
                    if not _rf_same(_rf_os.fstat(child), _rf_os.stat(name, dir_fd=fd, follow_symlinks=False)):
                        _rf_fail("ROOTFS_IDENTITY_RACED")
                finally:
                    _rf_os.close(child)
            elif kind == "symlink":
                if (not _rf_stat.S_ISLNK(named.st_mode) or named.st_uid != 0 or named.st_gid != 0
                        or _rf_stat.S_IMODE(named.st_mode) != wanted_mode or named.st_nlink != 1
                        or _rf_os.readlink(name, dir_fd=fd) != payload
                        or named.st_size != len(payload.encode("ascii"))):
                    _rf_fail("ROOTFS_SYMLINK_METADATA")
                if not _rf_same(named, _rf_os.stat(name, dir_fd=fd, follow_symlinks=False)):
                    _rf_fail("ROOTFS_IDENTITY_RACED")
                entries[rel] = _rf_identity(named, kind, wanted_mode, payload)
            else:
                if (not _rf_stat.S_ISREG(named.st_mode) or named.st_uid != 0 or named.st_gid != 0
                        or _rf_stat.S_IMODE(named.st_mode) != wanted_mode or named.st_nlink != 1
                        or named.st_size != len(payload)):
                    _rf_fail("ROOTFS_FILE_METADATA")
                leaf = _rf_os.open(name, _rf_os.O_RDONLY | _rf_os.O_NOFOLLOW | _rf_os.O_CLOEXEC
                                   | _rf_os.O_NONBLOCK, dir_fd=fd)
                try:
                    if not _rf_same(named, _rf_os.fstat(leaf)):
                        _rf_fail("ROOTFS_IDENTITY_RACED")
                    data = _rf_os.read(leaf, len(payload) + 1)
                    if data != payload or not _rf_same(named, _rf_os.fstat(leaf)):
                        _rf_fail("ROOTFS_FILE_CONTENT_OR_RACE")
                finally:
                    _rf_os.close(leaf)
                if not _rf_same(named, _rf_os.stat(name, dir_fd=fd, follow_symlinks=False)):
                    _rf_fail("ROOTFS_IDENTITY_RACED")
                entries[rel] = _rf_identity(named, kind, wanted_mode)
        if not _rf_same(before, _rf_os.fstat(fd)):
            _rf_fail("ROOTFS_IDENTITY_RACED")

    parent, name = _rf_parent(root)
    fd = None
    try:
        named = _rf_os.stat(name, dir_fd=parent, follow_symlinks=False)
        fd = _rf_os.open(name, _rf_flags(), dir_fd=parent)
        opened = _rf_os.fstat(fd)
        if not _rf_same(named, opened):
            _rf_fail("ROOTFS_IDENTITY_RACED")
        walk(fd, "", opened)
        if not _rf_same(opened, _rf_os.stat(name, dir_fd=parent, follow_symlinks=False)):
            _rf_fail("ROOTFS_IDENTITY_RACED")
    finally:
        if fd is not None:
            _rf_os.close(fd)
        _rf_os.close(parent)
    value = {"schema": "registration-rootfs-identity-v2", "entries": entries}
    validate_rootfs_identity(value, marker)
    if expected_identity is not None and value != expected_identity:
        _rf_fail("ROOTFS_STAGED_IDENTITY_CHANGED")
    return value


def create_rootfs_layout(root, marker):
    """Create a new exact tree, never overwrite or repair an existing tree."""
    specs = _rf_specs(marker)
    parent, name = _rf_parent(root)
    fd = None
    try:
        _rf_os.mkdir(name, 0o755, dir_fd=parent)
        fd = _rf_os.open(name, _rf_flags(), dir_fd=parent)
        _rf_os.fchmod(fd, 0o755)
        created = _rf_os.fstat(fd)
        for rel in sorted((x for x, v in specs.items() if x and v[0] == "directory"),
                          key=lambda x: (x.count("/"), x)):
            parts = rel.split("/")
            owner = _rf_os.dup(fd)
            try:
                for part in parts[:-1]:
                    child = _rf_os.open(part, _rf_flags(), dir_fd=owner)
                    _rf_os.close(owner)
                    owner = child
                _rf_os.mkdir(parts[-1], specs[rel][1], dir_fd=owner)
                child = _rf_os.open(parts[-1], _rf_flags(), dir_fd=owner)
                try:
                    _rf_os.fchmod(child, specs[rel][1])
                    _rf_os.fsync(child)
                finally:
                    _rf_os.close(child)
                _rf_os.fsync(owner)
            finally:
                _rf_os.close(owner)
        for rel, (kind, mode, payload) in specs.items():
            if kind == "symlink":
                _rf_os.symlink(payload, rel, dir_fd=fd)
            elif kind == "file":
                folder, _, leafname = rel.rpartition("/")
                owner = _rf_os.open(folder, _rf_flags(), dir_fd=fd)
                leaf = None
                try:
                    leaf = _rf_os.open(leafname, _rf_os.O_WRONLY | _rf_os.O_CREAT | _rf_os.O_EXCL
                                      | _rf_os.O_NOFOLLOW | _rf_os.O_CLOEXEC, mode, dir_fd=owner)
                    _rf_os.fchmod(leaf, mode)
                    offset = 0
                    while offset < len(payload):
                        count = _rf_os.write(leaf, payload[offset:])
                        if not count:
                            _rf_fail("ROOTFS_SHORT_WRITE")
                        offset += count
                    _rf_os.fsync(leaf)
                    _rf_os.fsync(owner)
                finally:
                    if leaf is not None:
                        _rf_os.close(leaf)
                    _rf_os.close(owner)
        _rf_os.fsync(fd)
        _rf_os.fsync(parent)
        identity = check_rootfs_layout(root, marker)
        recorded = identity["entries"][""]
        if ((recorded["dev"], recorded["ino"]) != (created.st_dev, created.st_ino)
                or not _rf_same(_rf_os.fstat(fd), _rf_os.stat(name, dir_fd=parent, follow_symlinks=False))):
            _rf_fail("ROOTFS_CREATED_IDENTITY_CHANGED")
        return identity
    finally:
        if fd is not None:
            _rf_os.close(fd)
        _rf_os.close(parent)
