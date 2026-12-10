"""Offline metadata fixtures: no SDK, network, service or device operations."""

import importlib.util
import os
from pathlib import Path
import posixpath
import stat
import tempfile
import types
import unittest


MODULE = Path(__file__).resolve().parents[1] / "tools/device-gateway-isolation/log_budget.py"
SPEC = importlib.util.spec_from_file_location("smartpm_test_log_budget", MODULE)
BUDGET = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUDGET)


class Node:
    serial = 10

    def __init__(self, mode, uid=1001, size=0):
        Node.serial += 1
        self.ino, self.mode, self.uid, self.size = Node.serial, mode, uid, size
        self.nlink, self.mtime, self.ctime = 1, 10, 10

    def info(self):
        return types.SimpleNamespace(st_dev=5, st_ino=self.ino, st_mode=self.mode,
                                     st_uid=self.uid, st_gid=self.uid, st_nlink=self.nlink,
                                     st_size=self.size, st_mtime_ns=self.mtime,
                                     st_ctime_ns=self.ctime)


class Entries:
    def __init__(self, names, hook):
        self.names, self.hook = names, hook

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def __iter__(self):
        if self.hook:
            self.hook()
        return iter(types.SimpleNamespace(name=name) for name in self.names)


class FakeIO:
    O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_CLOEXEC = 0, 0x10000, 0x20000, 0x40000

    def __init__(self):
        self.nodes, self.handles, self.opens = {}, {}, []
        self.serial, self.scan_hook = 100, None
        for path, owner, mode in (("/", 0, 0o755), ("/app", 1001, 0o755),
                                  ("/app/private", 1001, 0o700),
                                  ("/app/private/session", 1001, 0o700)):
            self.directory(path, owner, mode)

    def directory(self, path, uid=1001, mode=0o755):
        self.nodes[path] = Node(stat.S_IFDIR | mode, uid)
        return self.nodes[path]

    def file(self, path, size=0, uid=1001, mode=0o600):
        self.nodes[path] = Node(stat.S_IFREG | mode, uid, size)
        return self.nodes[path]

    def _path(self, name, descriptor=None):
        return name if descriptor is None else posixpath.join(self.handles[descriptor][0], name)

    def open(self, name, flags, dir_fd=None):
        path = self._path(name, dir_fd)
        self.opens.append((path, flags))
        if not flags & self.O_DIRECTORY or not flags & self.O_NOFOLLOW:
            raise AssertionError("A log file was opened or nofollow was omitted")
        node = self.nodes.get(path)
        if node is None:
            raise FileNotFoundError("untrusted-name-must-not-escape")
        if not stat.S_ISDIR(node.mode):
            raise OSError("untrusted-name-must-not-escape")
        self.serial += 1
        self.handles[self.serial] = (path, node)
        return self.serial

    def writer(self, path):
        self.serial += 1
        self.handles[self.serial] = (path, self.nodes[path])
        return self.serial

    def close(self, descriptor):
        del self.handles[descriptor]

    def fstat(self, descriptor):
        return self.handles[descriptor][1].info()

    def stat(self, name, *, dir_fd, follow_symlinks):
        if follow_symlinks is not False:
            raise AssertionError("A symbolic link was followed")
        node = self.nodes.get(self._path(name, dir_fd))
        if node is None:
            raise FileNotFoundError("untrusted-name-must-not-escape")
        return node.info()

    def scandir(self, descriptor):
        path = self.handles[descriptor][0]
        names = [posixpath.basename(name) for name in self.nodes
                 if name != path and posixpath.dirname(name) == path]
        hook, self.scan_hook = self.scan_hook, None
        return Entries(names, hook)

    def read(self, *_args):
        raise AssertionError("Log contents must not be read")


class LogBudgetTests(unittest.TestCase):
    def fixture(self, logs=True):
        io = FakeIO()
        if logs:
            io.directory("/app/logs")
        return io, BUDGET.LogBudget("/app", "/app/private/session", 1001, io=io)

    def assert_code(self, code, callback):
        with self.assertRaises(BUDGET.LogBudgetError) as raised:
            callback()
        self.assertEqual(raised.exception.code, code)
        self.assertEqual(str(raised.exception), code)

    def stdio(self, io):
        result = []
        for name in BUDGET.LOG_BUDGET_STDIO:
            path = "/app/private/session/" + name
            io.file(path)
            result.append(io.writer(path))
        return result

    def test_missing_logs_and_prestart_slots_are_allowed(self):
        io, budget = self.fixture(logs=False)
        sample = budget.check("PRE_START")
        self.assertEqual(sample["observedBytes"], 0)
        self.assertFalse(sample["contentsRead"])
        self.assertFalse(sample["contentHashesComputed"])
        self.assertEqual(io.handles, {})

    def test_native_and_bound_stdio_metadata_count_once(self):
        io, budget = self.fixture()
        io.directory("/app/logs/nested")
        io.file("/app/logs/nested/part", 123)
        descriptors = self.stdio(io)
        io.nodes["/app/private/session/guard.stderr"].size = 7
        budget.bind_stdio(descriptors)
        sample = budget.check("READY")
        self.assertEqual(sample["observedBytes"], 130)
        self.assertEqual(sample["entriesObserved"], 6)
        self.assertEqual(sample["stdioFilesObserved"], 4)
        self.assertEqual(sample["nativeFilesObserved"], 1)
        self.assertTrue(all(flags & io.O_NOFOLLOW and flags & io.O_DIRECTORY for _name, flags in io.opens))
        self.assertEqual(set(io.handles), set(descriptors))

    def test_file_soft_threshold_is_a_stop_not_a_silent_allowance(self):
        io, budget = self.fixture()
        node = io.file("/app/logs/part", BUDGET.LOG_BUDGET_FILE_BYTES - 1)
        self.assertEqual(budget.check()["observedBytes"], node.size)
        node.size += 1
        self.assert_code("LOG_BUDGET_FILE_SOFT_LIMIT", budget.check)

    def test_total_soft_threshold_uses_native_and_stdio_together(self):
        io, budget = self.fixture()
        descriptors = self.stdio(io)
        for name in BUDGET.LOG_BUDGET_STDIO:
            io.nodes["/app/private/session/" + name].size = 7 * 1024 * 1024
        io.file("/app/logs/part", 4 * 1024 * 1024)
        budget.bind_stdio(descriptors)
        self.assert_code("LOG_BUDGET_TOTAL_SOFT_LIMIT", budget.check)

    def test_entry_and_depth_bounds(self):
        io, budget = self.fixture()
        for index in range(129):
            io.file("/app/logs/file" + str(index))
        self.assert_code("LOG_BUDGET_ENTRY_LIMIT", budget.check)
        io, budget = self.fixture()
        path = "/app/logs"
        for _depth in range(6):
            path += "/child"
            io.directory(path)
        self.assert_code("LOG_BUDGET_DEPTH_LIMIT", budget.check)

    def test_symlink_special_hardlink_and_foreign_file_owner_refused(self):
        for mutation in (lambda node: setattr(node, "mode", stat.S_IFLNK | 0o777),
                         lambda node: setattr(node, "mode", stat.S_IFIFO | 0o600),
                         lambda node: setattr(node, "nlink", 2),
                         lambda node: setattr(node, "uid", 2002),
                         lambda node: setattr(node, "mode", stat.S_IFREG | 0o622)):
            io, budget = self.fixture()
            mutation(io.file("/app/logs/untrusted"))
            self.assert_code("LOG_BUDGET_UNSAFE_FILE", budget.check)

    def test_symlink_foreign_or_writable_directory_refused(self):
        for mutation in (lambda node: setattr(node, "mode", stat.S_IFLNK | 0o777),
                         lambda node: setattr(node, "uid", 2002),
                         lambda node: setattr(node, "mode", stat.S_IFDIR | 0o777)):
            io, budget = self.fixture()
            mutation(io.nodes["/app/logs"])
            self.assert_code("LOG_BUDGET_UNSAFE_DIRECTORY", budget.check)

    def test_replaced_directory_and_scan_time_mutation_refused(self):
        io, budget = self.fixture()
        budget.check()
        io.directory("/app/logs")
        self.assert_code("LOG_BUDGET_DIRECTORY_CHANGED", budget.check)
        io, budget = self.fixture()
        io.scan_hook = lambda: setattr(io.nodes["/app/logs"], "ctime", 11)
        self.assert_code("LOG_BUDGET_DIRECTORY_UNSTABLE", budget.check)

    def test_valid_directory_addition_between_samples_does_not_pin_nlink(self):
        io, budget = self.fixture(logs=False)
        budget.check("PRE_START")
        io.directory("/app/logs")
        io.nodes["/app"].nlink += 1
        io.nodes["/app"].mtime += 1
        self.assertEqual(budget.check("STARTUP")["entriesObserved"], 0)
        io.directory("/app/logs/new-part")
        io.nodes["/app/logs"].nlink += 1
        io.nodes["/app/logs"].mtime += 1
        self.assertEqual(budget.check("READY")["entriesObserved"], 1)

    def test_stdio_name_must_still_reference_open_writer(self):
        io, budget = self.fixture()
        budget.bind_stdio(self.stdio(io))
        io.file("/app/private/session/guard.stderr")
        self.assert_code("LOG_BUDGET_STDIO_IDENTITY_CHANGED", budget.check)

    def test_missing_bound_stdio_and_duplicate_fd_rejected(self):
        io, budget = self.fixture()
        descriptors = self.stdio(io)
        self.assert_code("LOG_BUDGET_STDIO_BINDING_INVALID", lambda: budget.bind_stdio([descriptors[0]] * 4))
        budget.bind_stdio(descriptors)
        del io.nodes["/app/private/session/guard.stdout"]
        self.assert_code("LOG_BUDGET_STDIO_MISSING", budget.check)

    def test_backend_without_nofollow_is_not_downgraded(self):
        io = FakeIO()
        io.O_NOFOLLOW = 0
        self.assert_code("LOG_BUDGET_METADATA_UNSUPPORTED", lambda: BUDGET.LogBudget("/app", "/app/private/session", 1001, io=io))

    def test_io_error_details_are_not_exposed(self):
        io, budget = self.fixture()
        io.scandir = lambda _fd: (_ for _ in ()).throw(PermissionError("PRIVATE_LOG_OR_CREDENTIAL_NAME"))
        self.assert_code("LOG_BUDGET_METADATA_UNAVAILABLE", budget.check)

    def test_policy_is_provisional_and_does_not_claim_sigxfsz_prevention(self):
        policy = BUDGET.LogBudget.policy()
        self.assertTrue(policy["provisional"])
        self.assertTrue(policy["pollingDoesNotPreventBurstLimit"])
        self.assertFalse(policy["longTermRotationImplemented"])
        self.assertEqual(policy["runtimeFileLimitBytesUnchanged"], 16 * 1024 * 1024)


HAS_POSIX = os.name == "posix" and all(getattr(os, key, 0) for key in ("O_DIRECTORY", "O_NOFOLLOW", "O_CLOEXEC"))


@unittest.skipUnless(HAS_POSIX, "Linux/POSIX nofollow + dir_fd metadata is required; Windows is not substituted")
class RealLogBudgetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="synthetic-log-budget-", dir=Path(__file__).resolve().parent)
        self.addCleanup(self.temp.cleanup)
        self.app = Path(self.temp.name) / "app"
        self.app.mkdir(mode=0o700)
        self.stdio = self.app / "private"
        self.stdio.mkdir(mode=0o700)
        self.logs = self.app / "logs"
        self.logs.mkdir(mode=0o700)
        self.budget = BUDGET.LogBudget(self.app, self.stdio, os.getuid())
        self.descriptors = []
        self.addCleanup(lambda: [os.close(fd) for fd in self.descriptors])

    def file(self, path, size=0):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        os.ftruncate(fd, size)
        return fd

    def test_real_metadata_and_writer_binding(self):
        for name in BUDGET.LOG_BUDGET_STDIO:
            self.descriptors.append(self.file(self.stdio / name))
        native = self.file(self.logs / "synthetic-part", 5)
        os.close(native)
        self.budget.bind_stdio(self.descriptors)
        sample = self.budget.check("READY")
        self.assertEqual(sample["observedBytes"], 5)
        self.assertEqual(sample["stdioFilesObserved"], 4)

    def test_real_sparse_soft_limit_refuses_without_truncating(self):
        path = self.logs / "synthetic-part"
        fd = self.file(path, BUDGET.LOG_BUDGET_FILE_BYTES)
        try:
            with self.assertRaisesRegex(BUDGET.LogBudgetError, "LOG_BUDGET_FILE_SOFT_LIMIT"):
                self.budget.check("PRE_START")
            self.assertEqual(os.fstat(fd).st_size, BUDGET.LOG_BUDGET_FILE_BYTES)
        finally:
            os.close(fd)

    def test_real_symlink_and_hardlink_refused(self):
        target = self.logs / "synthetic-target"
        os.close(self.file(target))
        link = self.logs / "synthetic-link"
        link.symlink_to(target.name)
        with self.assertRaisesRegex(BUDGET.LogBudgetError, "LOG_BUDGET_UNSAFE_FILE"):
            self.budget.check()
        link.unlink()
        os.link(target, link)
        with self.assertRaisesRegex(BUDGET.LogBudgetError, "LOG_BUDGET_UNSAFE_FILE"):
            self.budget.check()

    def test_real_stdio_replacement_is_not_blessed(self):
        for name in BUDGET.LOG_BUDGET_STDIO:
            self.descriptors.append(self.file(self.stdio / name))
        self.budget.bind_stdio(self.descriptors)
        name = self.stdio / "guard.stderr"
        name.rename(self.stdio / "retained-original")
        os.close(self.file(name))
        with self.assertRaisesRegex(BUDGET.LogBudgetError, "LOG_BUDGET_STDIO_IDENTITY_CHANGED"):
            self.budget.check("READY")

    def test_real_directory_replacement_is_not_blessed(self):
        self.budget.check()
        self.logs.rename(self.app / "retained-logs")
        self.logs.mkdir(mode=0o700)
        with self.assertRaisesRegex(BUDGET.LogBudgetError, "LOG_BUDGET_DIRECTORY_CHANGED"):
            self.budget.check()

    def test_real_valid_new_logs_and_child_directory_between_samples(self):
        self.logs.rmdir()
        self.budget.check("PRE_START")
        self.logs.mkdir(mode=0o700)
        self.assertEqual(self.budget.check("STARTUP")["entriesObserved"], 0)
        (self.logs / "synthetic-child").mkdir(mode=0o700)
        self.assertEqual(self.budget.check("READY")["entriesObserved"], 1)


if __name__ == "__main__":
    unittest.main()
