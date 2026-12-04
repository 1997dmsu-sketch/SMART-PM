"""Bounded metadata-only log observation for a future isolated Gateway cycle.

The 8 MiB per-file and 32 MiB observed-total soft budgets are provisional.
Polling cannot prevent a burst from reaching the unchanged 16 MiB RLIMIT_FSIZE.
This observer neither reads file contents nor rotates, truncates or deletes logs.
"""

import os
import posixpath
import stat


LOG_BUDGET_FILE_BYTES = 8 * 1024 * 1024
LOG_BUDGET_TOTAL_BYTES = 32 * 1024 * 1024
LOG_BUDGET_ENTRIES = 128
LOG_BUDGET_DEPTH = 5
LOG_BUDGET_STDIO = ("gateway.stdout", "gateway.stderr", "guard.stdout", "guard.stderr")


class LogBudgetError(RuntimeError):
    """A fixed reason code only; an untrusted name never enters status output."""

    def __init__(self, code):
        self.code = code
        super().__init__(code)


class LogBudget:
    """Check APP/logs and four fixed stdio slots without opening log files.

    ``io`` is an offline-test seam. Real use requires Linux dir_fd/nofollow
    operations; a backend without those flags is refused rather than downgraded.
    Directory identity is pinned between samples and metadata must stay stable
    during each bounded directory enumeration. Stdio names must retain the
    identities of the already-open writer descriptors after ``bind_stdio``.
    """

    def __init__(self, app, stdio_directory, owner_uid, io=None):
        self.io = os if io is None else io
        self.app = self._absolute(app)
        self.stdio_directory = self._absolute(stdio_directory)
        if (type(owner_uid) is not int or owner_uid < 0
                or not self.stdio_directory.startswith(self.app.rstrip("/") + "/")):
            raise LogBudgetError("LOG_BUDGET_INVALID_CONFIGURATION")
        self.uid = owner_uid
        required = ("O_DIRECTORY", "O_NOFOLLOW", "O_CLOEXEC")
        if any(not getattr(self.io, key, 0) for key in required):
            raise LogBudgetError("LOG_BUDGET_METADATA_UNSUPPORTED")
        self.flags = (self.io.O_RDONLY | self.io.O_DIRECTORY
                      | self.io.O_NOFOLLOW | self.io.O_CLOEXEC)
        self._directories = {}
        self._stdio = None
        self.last_phase = None

    @staticmethod
    def _absolute(value):
        value = os.fspath(value)
        if (not isinstance(value, str) or not value.startswith("/")
                or value == "/" or len(value) > 4096 or "\x00" in value
                or len(value.split("/")) > 17
                or any(part in ("", ".", "..") for part in value.split("/")[1:])
                or any(len(part) > 255 for part in value.split("/")[1:])
                or posixpath.normpath(value) != value):
            raise LogBudgetError("LOG_BUDGET_INVALID_CONFIGURATION")
        return value

    @staticmethod
    def policy():
        return {"schema": "smartpm-log-budget-policy-v1", "provisional": True,
                "fileSoftLimitBytes": LOG_BUDGET_FILE_BYTES,
                "observedTotalSoftLimitBytes": LOG_BUDGET_TOTAL_BYTES,
                "maxEntries": LOG_BUDGET_ENTRIES, "maxDepth": LOG_BUDGET_DEPTH,
                "runtimeFileLimitBytesUnchanged": 16 * 1024 * 1024,
                "pollingDoesNotPreventBurstLimit": True,
                "longTermRotationImplemented": False}

    @staticmethod
    def _identity(info):
        return tuple(getattr(info, key) for key in (
            "st_dev", "st_ino", "st_uid", "st_gid", "st_mode", "st_nlink"))

    @classmethod
    def _directory_snapshot(cls, info):
        return cls._identity(info) + (info.st_mtime_ns, info.st_ctime_ns)

    def _directory(self, info, exact_owner=False, private=False):
        owners = (self.uid,) if exact_owner else (0, self.uid)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid not in owners
                or info.st_mode & 0o022
                or private and stat.S_IMODE(info.st_mode) != 0o700):
            raise LogBudgetError("LOG_BUDGET_UNSAFE_DIRECTORY")

    def _pin_directory(self, key, info):
        # Adding a valid child directory can change nlink between observations.
        # The inode/type/owner/mode stay pinned; nlink and timestamps must remain
        # stable during the current enumeration, not across separate samples.
        identity = self._identity(info)[:5]
        previous = self._directories.setdefault(key, identity)
        if previous != identity:
            raise LogBudgetError("LOG_BUDGET_DIRECTORY_CHANGED")

    def _child_directory(self, parent, name, key, exact_owner=False, private=False):
        before = self.io.stat(name, dir_fd=parent, follow_symlinks=False)
        self._directory(before, exact_owner, private)
        child = self.io.open(name, self.flags, dir_fd=parent)
        try:
            opened = self.io.fstat(child)
            named = self.io.stat(name, dir_fd=parent, follow_symlinks=False)
            self._directory(opened, exact_owner, private)
            if (self._directory_snapshot(before) != self._directory_snapshot(opened)
                    or self._directory_snapshot(opened) != self._directory_snapshot(named)):
                raise LogBudgetError("LOG_BUDGET_DIRECTORY_UNSTABLE")
            self._pin_directory(key, opened)
            return child
        except BaseException:
            self.io.close(child)
            raise

    def _open_absolute(self, path, private=False):
        current = self.io.open("/", self.flags)
        try:
            self._directory(self.io.fstat(current))
            parts = path.split("/")[1:]
            for index, part in enumerate(parts):
                final = index == len(parts) - 1
                key = "/" + "/".join(parts[:index + 1])
                child = self._child_directory(current, part, key,
                                              exact_owner=final, private=private and final)
                self.io.close(current)
                current = child
            return current
        except BaseException:
            self.io.close(current)
            raise

    def _regular(self, info, private=False):
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != self.uid
                or info.st_nlink != 1 or info.st_mode & 0o022
                or type(info.st_size) is not int or info.st_size < 0
                or private and stat.S_IMODE(info.st_mode) != 0o600):
            raise LogBudgetError("LOG_BUDGET_UNSAFE_FILE")

    def bind_stdio(self, descriptors):
        """Pin the four existing writer FDs; never create or open a log file."""
        try:
            if self._stdio is not None or len(descriptors) != len(LOG_BUDGET_STDIO):
                raise LogBudgetError("LOG_BUDGET_STDIO_BINDING_INVALID")
            result = []
            for descriptor in descriptors:
                if type(descriptor) is not int or descriptor < 0:
                    raise LogBudgetError("LOG_BUDGET_STDIO_BINDING_INVALID")
                info = self.io.fstat(descriptor)
                self._regular(info, private=True)
                result.append((descriptor, self._identity(info)))
            if len({identity[:2] for _fd, identity in result}) != len(LOG_BUDGET_STDIO):
                raise LogBudgetError("LOG_BUDGET_STDIO_BINDING_INVALID")
            self._stdio = tuple(result)
        except LogBudgetError:
            raise
        except (OSError, TypeError, ValueError, AttributeError):
            raise LogBudgetError("LOG_BUDGET_METADATA_UNAVAILABLE") from None

    def check(self, phase="STARTUP"):
        if phase not in ("PRE_START", "STARTUP", "READY"):
            raise LogBudgetError("LOG_BUDGET_INVALID_PHASE")
        self.last_phase = phase
        app = stdio = logs = None
        try:
            app = self._open_absolute(self.app)
            stdio = self._open_absolute(self.stdio_directory, private=True)
            app_before = self._directory_snapshot(self.io.fstat(app))
            stdio_before = self._directory_snapshot(self.io.fstat(stdio))
            result = {"metadataOnly": True, "phase": phase, "contentsRead": False,
                      "contentHashesComputed": False, "observedBytes": 0,
                      "entriesObserved": 0, "nativeFilesObserved": 0,
                      "stdioFilesObserved": 0, "policyProvisional": True}
            identities = set()

            def count_entry():
                result["entriesObserved"] += 1
                if result["entriesObserved"] > LOG_BUDGET_ENTRIES:
                    raise LogBudgetError("LOG_BUDGET_ENTRY_LIMIT")

            def account(info, kind):
                self._regular(info, private=kind == "stdio")
                identity = (info.st_dev, info.st_ino)
                if identity in identities:
                    raise LogBudgetError("LOG_BUDGET_FILE_ALIAS")
                identities.add(identity)
                if info.st_size >= LOG_BUDGET_FILE_BYTES:
                    raise LogBudgetError("LOG_BUDGET_FILE_SOFT_LIMIT")
                result["observedBytes"] += info.st_size
                if result["observedBytes"] >= LOG_BUDGET_TOTAL_BYTES:
                    raise LogBudgetError("LOG_BUDGET_TOTAL_SOFT_LIMIT")
                result["stdioFilesObserved" if kind == "stdio" else "nativeFilesObserved"] += 1

            for index, name in enumerate(LOG_BUDGET_STDIO):
                try:
                    before = self.io.stat(name, dir_fd=stdio, follow_symlinks=False)
                except FileNotFoundError:
                    if self._stdio is not None:
                        raise LogBudgetError("LOG_BUDGET_STDIO_MISSING") from None
                    continue
                count_entry()
                self._regular(before, private=True)
                if self._stdio is not None:
                    descriptor, expected = self._stdio[index]
                    opened = self.io.fstat(descriptor)
                    self._regular(opened, private=True)
                    if self._identity(before) != expected or self._identity(opened) != expected:
                        raise LogBudgetError("LOG_BUDGET_STDIO_IDENTITY_CHANGED")
                after = self.io.stat(name, dir_fd=stdio, follow_symlinks=False)
                if self._identity(before) != self._identity(after) or after.st_size < before.st_size:
                    raise LogBudgetError("LOG_BUDGET_FILE_UNSTABLE")
                account(after, "stdio")

            def walk(folder, key, depth):
                snapshot = self._directory_snapshot(self.io.fstat(folder))
                names = []
                with self.io.scandir(folder) as iterator:
                    for entry in iterator:
                        count_entry()
                        name = entry.name
                        if (not isinstance(name, str) or name in ("", ".", "..")
                                or "/" in name or any(ord(char) < 32 or ord(char) == 127 for char in name)
                                or name in names):
                            raise LogBudgetError("LOG_BUDGET_INVALID_ENTRY")
                        names.append(name)
                for name in sorted(names):
                    info = self.io.stat(name, dir_fd=folder, follow_symlinks=False)
                    child_key = key + "/" + name
                    if stat.S_ISDIR(info.st_mode):
                        if depth >= LOG_BUDGET_DEPTH:
                            raise LogBudgetError("LOG_BUDGET_DEPTH_LIMIT")
                        child = self._child_directory(folder, name, child_key, exact_owner=True)
                        try:
                            walk(child, child_key, depth + 1)
                        finally:
                            self.io.close(child)
                    else:
                        self._regular(info)
                        after = self.io.stat(name, dir_fd=folder, follow_symlinks=False)
                        if self._identity(info) != self._identity(after) or after.st_size < info.st_size:
                            raise LogBudgetError("LOG_BUDGET_FILE_UNSTABLE")
                        account(after, "native")
                if snapshot != self._directory_snapshot(self.io.fstat(folder)):
                    raise LogBudgetError("LOG_BUDGET_DIRECTORY_UNSTABLE")

            try:
                logs = self._child_directory(app, "logs", self.app + "/logs", exact_owner=True)
            except FileNotFoundError:
                if self.app + "/logs" in self._directories:
                    raise LogBudgetError("LOG_BUDGET_DIRECTORY_CHANGED") from None
            if logs is not None:
                walk(logs, self.app + "/logs", 0)
            if (app_before != self._directory_snapshot(self.io.fstat(app))
                    or stdio_before != self._directory_snapshot(self.io.fstat(stdio))):
                raise LogBudgetError("LOG_BUDGET_DIRECTORY_UNSTABLE")
            for path, held, private in ((self.app, app, False),
                                        (self.stdio_directory, stdio, True)):
                current = self._open_absolute(path, private=private)
                try:
                    if self._identity(self.io.fstat(current)) != self._identity(self.io.fstat(held)):
                        raise LogBudgetError("LOG_BUDGET_DIRECTORY_CHANGED")
                finally:
                    self.io.close(current)
            return result
        except LogBudgetError:
            raise
        except (OSError, TypeError, ValueError, AttributeError, OverflowError):
            raise LogBudgetError("LOG_BUDGET_METADATA_UNAVAILABLE") from None
        finally:
            close_failed = False
            for descriptor in (logs, stdio, app):
                if descriptor is not None:
                    try:
                        self.io.close(descriptor)
                    except OSError:
                        close_failed = True
            if close_failed:
                raise LogBudgetError("LOG_BUDGET_METADATA_UNAVAILABLE")
