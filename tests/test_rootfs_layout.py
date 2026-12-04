"""Synthetic Linux filesystem policy tests: no SDK, service, or network IO."""
import copy
import importlib.util
import os
from pathlib import Path, PurePosixPath
import stat
import tempfile
import types
import unittest


TOOLS = Path(__file__).resolve().parents[1] / "tools" / "device-gateway-isolation"


def load_tool(name):
    spec = importlib.util.spec_from_file_location("synthetic_" + name, TOOLS / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeLinux:
    """In-memory fd-relative filesystem; links are never silently followed."""
    O_RDONLY = 0
    O_WRONLY = 1
    O_CREAT = 64
    O_EXCL = 128
    O_DIRECTORY = 65536
    O_NOFOLLOW = 131072
    O_CLOEXEC = 524288
    O_NONBLOCK = 2048
    fspath = staticmethod(os.fspath)

    def __init__(self):
        self.nodes = {}
        self.fds = {}
        self.serial = 10
        self.inode = 100
        self.clock = 1000
        self.events = []
        self.add("/", "directory")
        self.add("/sandbox", "directory")

    def add(self, path, kind, mode=0o755, data=b"", target=None):
        self.inode += 1
        self.clock += 1
        if kind == "symlink":
            mode = 0o777
        self.nodes[path] = {"kind": kind, "mode": mode, "uid": 0, "gid": 0,
                            "dev": 1, "ino": self.inode, "data": data, "target": target,
                            "mtime": self.clock, "ctime": self.clock}
        parent = str(PurePosixPath(path).parent)
        if parent in self.nodes and parent != path:
            self.nodes[parent]["mtime"] = self.clock
            self.nodes[parent]["ctime"] = self.clock

    def resolve(self, name, dir_fd=None):
        if str(name).startswith("/"):
            return str(PurePosixPath(name))
        if dir_fd not in self.fds:
            raise OSError("unknown synthetic directory descriptor")
        return str(PurePosixPath(self.fds[dir_fd][0]) / name)

    def children(self, path):
        return [str(PurePosixPath(name).name) for name in self.nodes
                if name != path and str(PurePosixPath(name).parent) == path]

    def metadata(self, path):
        node = self.nodes[path]
        kind = node["kind"]
        prefix = {"directory": stat.S_IFDIR, "file": stat.S_IFREG, "symlink": stat.S_IFLNK}[kind]
        size = len(node["target"].encode()) if kind == "symlink" else len(node["data"])
        nlink = node.get("nlink", 2 if kind == "directory" else 1)
        return types.SimpleNamespace(st_dev=node["dev"], st_ino=node["ino"],
            st_mode=prefix | node["mode"], st_uid=node["uid"], st_gid=node["gid"],
            st_nlink=nlink, st_size=size, st_mtime_ns=node["mtime"], st_ctime_ns=node["ctime"])

    def stat(self, name, *, dir_fd=None, follow_symlinks=False):
        if follow_symlinks:
            raise AssertionError("policy must not follow a named link")
        path = self.resolve(name, dir_fd)
        if path not in self.nodes:
            raise FileNotFoundError()
        return self.metadata(path)

    def open(self, name, flags, mode=0o600, *, dir_fd=None):
        path = self.resolve(name, dir_fd)
        self.events.append(("open", path, flags))
        if path in self.nodes and flags & self.O_CREAT and flags & self.O_EXCL:
            raise FileExistsError()
        if path not in self.nodes:
            if not flags & self.O_CREAT:
                raise FileNotFoundError()
            self.add(path, "file", mode)
        kind = self.nodes[path]["kind"]
        if kind == "symlink" and flags & self.O_NOFOLLOW:
            raise OSError("synthetic nofollow refusal")
        if flags & self.O_DIRECTORY and kind != "directory":
            raise NotADirectoryError()
        self.serial += 1
        self.fds[self.serial] = [path, 0]
        return self.serial

    def close(self, fd):
        del self.fds[fd]

    def dup(self, fd):
        self.serial += 1
        self.fds[self.serial] = list(self.fds[fd])
        return self.serial

    def fstat(self, fd):
        return self.metadata(self.fds[fd][0])

    def listdir(self, fd):
        return self.children(self.fds[fd][0])

    def mkdir(self, name, mode, *, dir_fd=None):
        path = self.resolve(name, dir_fd)
        if path in self.nodes:
            raise FileExistsError()
        self.add(path, "directory", mode)

    def fchmod(self, fd, mode):
        self.nodes[self.fds[fd][0]]["mode"] = mode

    def fsync(self, fd):
        self.events.append(("fsync", self.fds[fd][0]))

    def symlink(self, target, name, *, dir_fd=None):
        path = self.resolve(name, dir_fd)
        if path in self.nodes:
            raise FileExistsError()
        self.add(path, "symlink", target=target)

    def readlink(self, name, *, dir_fd=None):
        return self.nodes[self.resolve(name, dir_fd)]["target"]

    def read(self, fd, size):
        path, offset = self.fds[fd]
        self.events.append(("read", path))
        result = self.nodes[path]["data"][offset:offset + size]
        self.fds[fd][1] += len(result)
        return result

    def write(self, fd, data):
        path, offset = self.fds[fd]
        node = self.nodes[path]
        node["data"] = node["data"][:offset] + data + node["data"][offset + len(data):]
        self.fds[fd][1] += len(data)
        self.clock += 1
        node["mtime"] = node["ctime"] = self.clock
        return len(data)


class FakeFilesystemPolicyTests(unittest.TestCase):
    """Policy/race fault injection; fake fsync is not Linux durability proof."""
    def setUp(self):
        self.module = load_tool("rootfs_layout")
        self.fs = FakeLinux()
        self.module._rf_os = self.fs
        self.marker = b"synthetic sandbox marker\n"
        self.root = "/sandbox/new-root"
        self.identity = self.module.create_rootfs_layout(self.root, self.marker)

    def check(self):
        return self.module.check_rootfs_layout(self.root, self.marker, self.identity)

    def test_fresh_layout_and_staged_identity_match(self):
        self.assertEqual(self.check(), self.identity)
        self.assertEqual(self.fs.nodes[self.root + "/bin"]["target"], "usr/bin")
        self.assertEqual(self.fs.nodes[self.root + "/sbin"]["target"], "usr/sbin")
        self.assertEqual(self.fs.nodes[self.root + "/sys"]["mode"], 0o555)
        self.assertEqual(self.fs.nodes[self.root + "/var/tmp"]["mode"], 0o755)
        self.assertEqual(self.fs.fds, {})
        self.assertIn(("fsync", "/sandbox"), self.fs.events)

    def test_only_two_public_placeholder_files_are_read(self):
        self.fs.events.clear()
        self.check()
        self.assertEqual({x[1] for x in self.fs.events if x[0] == "read"},
                         {self.root + "/registration-control/relay.py",
                          self.root + "/etc/registration-sandbox-root"})

    def test_does_not_adopt_or_overwrite_existing_tree(self):
        before = copy.deepcopy(self.fs.nodes)
        with self.assertRaises(FileExistsError):
            self.module.create_rootfs_layout(self.root, self.marker)
        self.assertEqual(self.fs.nodes, before)

    def test_creation_does_not_bless_a_replacement_with_matching_contents(self):
        module = load_tool("rootfs_layout")
        fs = FakeLinux()
        module._rf_os = fs
        original = module.check_rootfs_layout
        def replaced(root, marker, expected_identity=None):
            fs.nodes[root]["ino"] += 100
            return original(root, marker, expected_identity)
        module.check_rootfs_layout = replaced
        with self.assertRaisesRegex(ValueError, "ROOTFS_CREATED_IDENTITY_CHANGED"):
            module.create_rootfs_layout("/sandbox/new-root", self.marker)
        self.assertEqual(fs.fds, {})

    def test_wrong_link_targets_and_replaced_link_identity(self):
        for target in ("/usr/bin", "../outside", "usr/sbin"):
            with self.subTest(target=target):
                self.fs.nodes[self.root + "/bin"]["target"] = target
                with self.assertRaises(self.module.RootfsLayoutError):
                    self.check()
        self.fs.nodes[self.root + "/bin"]["target"] = "usr/bin"
        self.fs.nodes[self.root + "/bin"]["ino"] += 100
        with self.assertRaisesRegex(ValueError, "ROOTFS_STAGED_IDENTITY_CHANGED"):
            self.check()

    def test_wrong_modes_and_owners_are_rejected(self):
        for relative, field, value in (("sys", "mode", 0o755), ("var/tmp", "mode", 0o777),
                                        ("usr/bin", "uid", 1000), ("sbin", "gid", 1000)):
            with self.subTest(relative=relative, field=field):
                node = self.fs.nodes[self.root + "/" + relative]
                before = node[field]
                node[field] = value
                with self.assertRaises(ValueError):
                    self.check()
                node[field] = before

    def test_unknown_and_sensitive_nodes_are_not_opened(self):
        for relative in ("app", "etc/shadow", "var/database", "run/systemd"):
            with self.subTest(relative=relative):
                name = self.root + "/" + relative
                self.fs.add(name, "file", 0o600, data=b"synthetic unreadable content")
                self.fs.events.clear()
                with self.assertRaisesRegex(ValueError, "ROOTFS_UNKNOWN_NODE"):
                    self.check()
                self.assertFalse(any(x[0] in ("open", "read") and x[1] == name for x in self.fs.events))
                del self.fs.nodes[name]

    def test_directory_replacement_and_marker_corruption(self):
        self.fs.nodes[self.root + "/usr"]["ino"] += 1
        with self.assertRaisesRegex(ValueError, "ROOTFS_STAGED_IDENTITY_CHANGED"):
            self.check()
        self.fs.nodes[self.root + "/usr"]["ino"] -= 1
        self.fs.nodes[self.root + "/etc/registration-sandbox-root"]["data"] = b"x" * len(self.marker)
        with self.assertRaisesRegex(ValueError, "ROOTFS_FILE_CONTENT_OR_RACE"):
            self.check()

    def test_symlink_race_is_rejected(self):
        original = self.fs.readlink
        def replaced(name, *, dir_fd=None):
            target = original(name, dir_fd=dir_fd)
            self.fs.nodes[self.fs.resolve(name, dir_fd)]["ino"] += 1
            return target
        self.fs.readlink = replaced
        with self.assertRaisesRegex(ValueError, "ROOTFS_IDENTITY_RACED"):
            self.check()

    def test_identity_schema_validation_is_pure_and_rejects_extra_fields(self):
        self.module._rf_os = types.SimpleNamespace()
        self.assertIs(self.module.validate_rootfs_identity(self.identity, self.marker), self.identity)
        for mutate in (lambda x: x["entries"][""].update(ino=True),
                       lambda x: x["entries"].update(unknown={}),
                       lambda x: x["entries"]["bin"].update(target="../outside")):
            changed = copy.deepcopy(self.identity)
            mutate(changed)
            with self.assertRaisesRegex(ValueError, "ROOTFS_IDENTITY_SCHEMA"):
                self.module.validate_rootfs_identity(changed, self.marker)


@unittest.skipUnless(os.name == "posix" and hasattr(os, "O_DIRECTORY")
                     and hasattr(os, "O_NOFOLLOW") and os.geteuid() == 0,
                     "requires Linux/POSIX root and real dir_fd/nofollow support")
class RealRootFilesystemTests(unittest.TestCase):
    """Real files and directory descriptors, only beneath a new fixture in cwd.

    Fixtures are deliberately retained. These checks do not run a service,
    exercise systemd mounts, or prove a power-loss/crash durability guarantee.
    """
    @classmethod
    def setUpClass(cls):
        parent = Path.cwd().resolve()
        for entry in (parent, *parent.parents):
            info = entry.lstat()
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_gid != 0
                    or info.st_mode & 0o022):
                raise unittest.SkipTest("requires a root-owned immutable cwd and ancestors")

    def setUp(self):
        self.module = load_tool("rootfs_layout")
        self.parent = Path(tempfile.mkdtemp(prefix="synthetic-rootfs-", dir=Path.cwd()))
        self.root = self.parent / "backing-root"
        self.marker = b"synthetic real filesystem marker\n"
        self.identity = self.module.create_rootfs_layout(self.root, self.marker)

    def check(self):
        return self.module.check_rootfs_layout(self.root, self.marker, self.identity)

    def test_real_creation_links_modes_and_identity_roundtrip(self):
        import json
        self.assertEqual(os.readlink(self.root / "bin"), "usr/bin")
        self.assertEqual(os.readlink(self.root / "sbin"), "usr/sbin")
        self.assertEqual(stat.S_IMODE((self.root / "sys").lstat().st_mode), 0o555)
        self.assertEqual(stat.S_IMODE((self.root / "var/tmp").lstat().st_mode), 0o755)
        self.assertEqual(self.module.check_rootfs_layout(self.root, self.marker,
                                                       json.loads(json.dumps(self.identity))), self.identity)

    def test_real_wrong_link_is_not_followed(self):
        alias = self.root / "bin"
        alias.unlink()
        alias.symlink_to("../outside-root")
        with self.assertRaisesRegex(ValueError, "ROOTFS_SYMLINK_METADATA"):
            self.check()

    def test_real_directory_alias_is_rejected_by_nofollow(self):
        directory = self.root / "usr/bin"
        directory.rmdir()
        directory.symlink_to("../lib", target_is_directory=True)
        with self.assertRaises((OSError, self.module.RootfsLayoutError)):
            self.check()

    def test_real_mode_and_owner_changes_are_rejected(self):
        (self.root / "sys").chmod(0o755)
        with self.assertRaisesRegex(ValueError, "ROOTFS_DIRECTORY_METADATA"):
            self.check()
        (self.root / "sys").chmod(0o555)
        os.chown(self.root / "usr/bin", 1001, 1001, follow_symlinks=False)
        with self.assertRaisesRegex(ValueError, "ROOTFS_DIRECTORY_METADATA"):
            self.check()

    def test_real_unknown_sensitive_fixture_rejected_before_leaf_open(self):
        (self.root / "etc/shadow").write_bytes(b"synthetic fixture, never credentials")
        opened = []
        class MetadataProxy:
            def __getattr__(self, key):
                return getattr(os, key)
            def open(self, name, flags, *args, **kwargs):
                opened.append(name)
                return os.open(name, flags, *args, **kwargs)
        self.module._rf_os = MetadataProxy()
        with self.assertRaisesRegex(ValueError, "ROOTFS_UNKNOWN_NODE"):
            self.check()
        self.assertNotIn("shadow", opened)

    def test_real_replaced_empty_file_identity_is_not_adopted(self):
        leaf = self.root / "registration-control/relay.py"
        held = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            leaf.unlink()
            leaf.write_bytes(b"")
            leaf.chmod(0o644)
            self.assertNotEqual(leaf.lstat().st_ino, os.fstat(held).st_ino)
            with self.assertRaisesRegex(ValueError, "ROOTFS_STAGED_IDENTITY_CHANGED"):
                self.check()
        finally:
            os.close(held)

    def test_real_identity_schema_validation_does_not_touch_a_rootfs(self):
        self.module._rf_os = object()
        self.assertIs(self.module.validate_rootfs_identity(self.identity, self.marker), self.identity)


if __name__ == "__main__":
    unittest.main()
