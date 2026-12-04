"""Build reviewed Python candidates in a fresh directory; never install or run them.

Inputs and outputs may contain private deployment literals. Keep both outside
this public worktree. This tool never edits a current control tree or registry.
"""
import argparse
import ast
import difflib
import hashlib
import json
import os
from pathlib import Path
import stat
import types


BASELINE_PINS = {
    "manage-registration.py": "fb669ed59361b460e51851678f2e5c97835610801b5f398a54b123930fb8f0bf",
    "supervise-admin.py": "3ce5639e8a3551b6615e1a8c641a1ec93119ed75a8475224f006b8e1c048429e",
    "prepare-admin.py": "b3e3b9b32b879eef88ea24b3d8ffe9af12bb169ce4ec017e4f5d3a36de661667",
}
SOURCES = tuple(BASELINE_PINS)
TOOL_DIRECTORY = Path(__file__).absolute().parent
PUBLIC_WORKTREE = TOOL_DIRECTORY.parent.parent
INTEGRATION_FILES = (
    "rootfs_integration.py", "rootfs_layout.py",
    "supervisor_integration.py", "log_budget.py",
)
LIMIT = 1024 * 1024
_STABLE = ("st_dev", "st_ino", "st_mode", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")


class BuildError(ValueError):
    """Fixed error code; do not disclose private source lines in CLI errors."""


def fail(code):
    raise BuildError(code)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def _reparse(info):
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)


def _same(left, right):
    return all(getattr(left, key) == getattr(right, key) for key in _STABLE)


def _absolute(path):
    path = Path(path)
    if not path.is_absolute() or ".." in path.parts:
        fail("ABSOLUTE_NORMAL_PATH_REQUIRED")
    return path


def _directory_chain(path):
    result = []
    for item in (*reversed(path.parents), path):
        try:
            info = item.lstat()
        except OSError:
            fail("ORDINARY_EXISTING_DIRECTORY_REQUIRED")
        if _reparse(info) or not stat.S_ISDIR(info.st_mode):
            fail("SYMLINK_OR_REPARSE_DIRECTORY_REJECTED")
        result.append((item, info))
    return result


def _check_chain(chain):
    for item, before in chain:
        try:
            after = item.lstat()
        except OSError:
            fail("DIRECTORY_IDENTITY_CHANGED")
        if (_reparse(after) or not stat.S_ISDIR(after.st_mode)
                or (before.st_dev, before.st_ino, before.st_mode)
                != (after.st_dev, after.st_ino, after.st_mode)):
            fail("DIRECTORY_IDENTITY_CHANGED")


def _read_regular(path):
    try:
        before = path.lstat()
        if (_reparse(before) or not stat.S_ISREG(before.st_mode)
                or before.st_nlink != 1 or not 0 < before.st_size <= LIMIT):
            fail("ORDINARY_SINGLE_LINK_SOURCE_REQUIRED")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        fd = os.open(path, flags)
        try:
            opened = os.fstat(fd)
            chunks, total = [], 0
            while True:
                block = os.read(fd, min(65536, LIMIT + 1 - total))
                if not block:
                    break
                chunks.append(block)
                total += len(block)
                if total > LIMIT:
                    fail("SOURCE_SIZE_BOUND")
            raw = b"".join(chunks)
            after = os.fstat(fd)
        finally:
            os.close(fd)
        named = path.lstat()
    except BuildError:
        raise
    except OSError:
        fail("SOURCE_READ_FAILED")
    # Windows path/handle ctime representations can differ. Compare that field
    # within each API while retaining cross-API identity, mode, size and mtime.
    common = tuple(key for key in _STABLE if key != "st_ctime_ns")
    if (any(getattr(before, key) != getattr(opened, key)
            or getattr(after, key) != getattr(named, key) for key in common)
            or not _same(before, named) or not _same(opened, after)
            or len(raw) != before.st_size):
        fail("SOURCE_CHANGED_DURING_READ")
    return raw


def _within(path, parent):
    try:
        path.relative_to(parent)
        return True
    except ValueError:
        return False


def _paths(baseline_dir, output_dir):
    baseline, output = _absolute(baseline_dir), _absolute(output_dir)
    baseline_chain = _directory_chain(baseline)
    output_parent_chain = _directory_chain(output.parent)
    if os.path.lexists(output):
        fail("OUTPUT_MUST_NOT_EXIST")
    base = baseline.resolve(strict=True)
    destination = output.parent.resolve(strict=True) / output.name
    if _within(destination, base):
        fail("OUTPUT_INSIDE_BASELINE_REJECTED")
    baseline_identity = (baseline_chain[-1][1].st_dev, baseline_chain[-1][1].st_ino)
    if any((info.st_dev, info.st_ino) == baseline_identity for _, info in output_parent_chain):
        fail("BASELINE_ALIAS_REJECTED")
    public = PUBLIC_WORKTREE.resolve(strict=True)
    if _within(destination, public):
        fail("PRIVATE_OUTPUT_INSIDE_PUBLIC_WORKTREE_REJECTED")
    return baseline, output, baseline_chain, output_parent_chain


def _baseline(path):
    if set(os.listdir(path)) != set(SOURCES):
        fail("EXACT_THREE_BASELINE_FILES_REQUIRED")
    result = {name: _read_regular(path / name) for name in SOURCES}
    if any(sha(result[name]) != BASELINE_PINS[name] for name in SOURCES):
        fail("BASELINE_PIN_MISMATCH")
    for raw in result.values():
        try:
            ast.parse(raw.decode("utf-8"))
        except (UnicodeError, SyntaxError, ValueError):
            fail("BASELINE_PYTHON_REJECTED")
    return result


def _integration_snapshot():
    chain = _directory_chain(TOOL_DIRECTORY)
    result = {name: _read_regular(TOOL_DIRECTORY / name) for name in INTEGRATION_FILES}
    _check_chain(chain)
    return result


def _load_transformers(snapshot):
    result = {}
    for role in ("rootfs", "supervisor"):
        name = role + "_integration.py"
        module = types.ModuleType("candidate_build_" + role)
        module.__file__ = str(TOOL_DIRECTORY / name)
        try:
            # Only reviewed public build-time transformers execute. Candidate
            # and private baseline sources are parsed, never imported or run.
            exec(compile(snapshot[name], module.__file__, "exec"), module.__dict__)
        except Exception:
            fail("PUBLIC_TRANSFORMER_LOAD_FAILED")
        if not callable(getattr(module, "apply", None)):
            fail("PUBLIC_TRANSFORMER_INTERFACE_REQUIRED")
        result[role] = module.apply
    return result


def _source(raw):
    try:
        return raw.decode("utf-8")
    except UnicodeError:
        fail("SOURCE_UTF8_REQUIRED")


def _supervisor_pin(source, old_pin, new_pin):
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        fail("CANDIDATE_PYTHON_REJECTED")
    bindings = [node for node in tree.body if isinstance(node, ast.Assign)
                and any(isinstance(target, ast.Name) and target.id == "CORE_PINS"
                        for target in node.targets)]
    if len(bindings) != 1 or len(bindings[0].targets) != 1 or not isinstance(bindings[0].value, ast.Dict):
        fail("EXACT_CORE_PINS_BINDING_REQUIRED")
    binding = bindings[0]
    matches = [value for key, value in zip(binding.value.keys, binding.value.values)
               if isinstance(key, ast.Constant) and key.value == "supervise-admin.py"]
    if (len(matches) != 1 or not isinstance(matches[0], ast.Constant)
            or matches[0].value != old_pin):
        fail("EXACT_OLD_SUPERVISOR_CORE_PIN_REQUIRED")
    selected = matches[0]
    historical = set()
    for node in tree.body:
        if (isinstance(node, ast.Assign) and any(isinstance(t, ast.Name)
                and t.id == "HISTORICAL_ACCESS_PINS" for t in node.targets)):
            historical.update(id(child) for child in ast.walk(node))
    extras = [node for node in ast.walk(tree) if isinstance(node, ast.Constant)
              and node.value == old_pin and node is not selected]
    if any(id(node) not in historical for node in extras):
        fail("UNREVIEWED_SUPERVISOR_PIN_REFERENCE")
    # AST columns are UTF-8 byte offsets, not Python string offsets.
    data = source.encode("utf-8")
    lines = data.splitlines(keepends=True)
    start = sum(map(len, lines[:selected.lineno - 1])) + selected.col_offset
    end = sum(map(len, lines[:selected.end_lineno - 1])) + selected.end_col_offset
    result = (data[:start] + json.dumps(new_pin).encode("ascii") + data[end:]).decode("utf-8")
    ast.parse(result)
    return result, len(extras)


def _registry_v2(source):
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        fail("CANDIDATE_PYTHON_REJECTED")
    for name in ("registry", "stage"):
        nodes = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == name]
        if len(nodes) != 1:
            fail("REGISTRY_V2_REQUIRED")
        strings = [node.value for node in ast.walk(nodes[0])
                   if isinstance(node, ast.Constant) and type(node.value) is str]
        if ("smartpm-registration-owned-units-v2" not in strings
                or "smartpm-registration-owned-units-v1" in strings):
            fail("REGISTRY_V2_REQUIRED")


def _write_new(directory, name, raw, guard):
    guard()
    target = directory / name
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(target, flags, 0o600)
        try:
            view = memoryview(raw)
            while view:
                count = os.write(fd, view)
                if count <= 0:
                    fail("OUTPUT_SHORT_WRITE")
                view = view[count:]
            os.fsync(fd)
        finally:
            os.close(fd)
    except BuildError:
        raise
    except OSError:
        fail("OUTPUT_WRITE_FAILED_PARTIAL_RETAINED")
    guard()
    info = target.lstat()
    if _reparse(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != len(raw):
        fail("OUTPUT_POSTIMAGE_REJECTED")


def build_candidate(baseline_dir, output_dir):
    baseline, output, base_chain, parent_chain = _paths(baseline_dir, output_dir)
    original = _baseline(baseline)
    integration = _integration_snapshot()
    transforms = _load_transformers(integration)
    try:
        supervisor = transforms["supervisor"](_source(original["supervise-admin.py"]))
        manager = transforms["rootfs"](_source(original["manage-registration.py"]))
    except Exception:
        fail("PUBLIC_TRANSFORMER_REJECTED_BASELINE")
    if type(supervisor) is not str or type(manager) is not str:
        fail("TRANSFORMER_SOURCE_TEXT_REQUIRED")
    if supervisor.encode("utf-8") == original["supervise-admin.py"]:
        fail("SUPERVISOR_CHANGE_REQUIRED")
    new_supervisor_pin = sha(supervisor.encode("utf-8"))
    manager, historical_count = _supervisor_pin(manager, BASELINE_PINS["supervise-admin.py"], new_supervisor_pin)
    _registry_v2(manager)
    candidates = {"manage-registration.py": manager.encode("utf-8"),
                  "supervise-admin.py": supervisor.encode("utf-8"),
                  "prepare-admin.py": original["prepare-admin.py"]}
    try:
        for raw in candidates.values():
            ast.parse(raw)
    except (SyntaxError, ValueError):
        fail("CANDIDATE_PYTHON_REJECTED")
    if integration != _integration_snapshot():
        fail("PUBLIC_INTEGRATION_CHANGED")
    _check_chain(base_chain)
    _check_chain(parent_chain)
    if _baseline(baseline) != original:
        fail("BASELINE_CHANGED_BEFORE_OUTPUT")
    # Exclusive creation only after all transforms and pins have passed. Never
    # remove a partial output or repair/reuse any pre-existing output directory.
    try:
        os.mkdir(output, 0o700)
    except OSError:
        fail("OUTPUT_MUST_NOT_EXIST")
    output_chain = _directory_chain(output)
    def guard():
        _check_chain(base_chain)
        _check_chain(parent_chain)
        _check_chain(output_chain)
    guard()
    diffs = output / "diffs"
    os.mkdir(diffs, 0o700)
    diff_chain = _directory_chain(diffs)
    def diff_guard():
        guard()
        _check_chain(diff_chain)
    artifacts = {}
    for name in SOURCES:
        _write_new(output, name, candidates[name], guard)
        diff = "".join(difflib.unified_diff(_source(original[name]).splitlines(keepends=True),
                    _source(candidates[name]).splitlines(keepends=True),
                    fromfile="baseline/" + name, tofile="candidate/" + name)).encode("utf-8")
        _write_new(diffs, name + ".diff", diff, diff_guard)
        artifacts["diffs/" + name + ".diff"] = {"bytes": len(diff), "sha256": sha(diff)}
    if _baseline(baseline) != original or integration != _integration_snapshot():
        fail("INPUT_CHANGED_PARTIAL_OUTPUT_RETAINED")
    manifest = {
        "schema": "device-gateway-isolation-candidate-v1",
        "candidateOnly": True,
        "freshIsolationCycleRequired": True,
        "activeControlReplacementAllowed": False,
        "servicesNetworkSdkOrDeviceCalled": False,
        "currentPinOrRegistryWritten": False,
        "registrationRegistrySchema": "smartpm-registration-owned-units-v2",
        "prepareUnchanged": True,
        "baselineSources": {name: {"bytes": len(original[name]), "sha256": sha(original[name])} for name in SOURCES},
        "candidateSources": {name: {"bytes": len(candidates[name]), "sha256": sha(candidates[name])} for name in SOURCES},
        "supervisorReferenceUpdate": {"binding": "CORE_PINS[supervise-admin.py]",
                                      "oldSHA256": BASELINE_PINS["supervise-admin.py"],
                                      "newSHA256": new_supervisor_pin},
        "historicalSupervisorReferencesPreserved": historical_count,
        "publicIntegrations": {name: {"bytes": len(raw), "sha256": sha(raw)} for name, raw in integration.items()},
        "diffs": artifacts,
    }
    _write_new(output, "manifest.json", (json.dumps(manifest, sort_keys=True, indent=2) + "\n").encode("ascii"), guard)
    return manifest


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-dir", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args(argv)
    try:
        manifest = build_candidate(args.baseline_dir, args.output_dir)
    except BuildError as error:
        print(json.dumps({"status": "CANDIDATE_BUILD_REJECTED", "reasonCode": str(error)}))
        return 2
    except Exception:
        print(json.dumps({"status": "CANDIDATE_BUILD_REJECTED", "reasonCode": "UNEXPECTED_BUILD_FAILURE"}))
        return 2
    print(json.dumps({"status": "LOCAL_CANDIDATE_BUILT_NOT_INSTALLED", "candidateOnly": True,
                      "candidateSources": manifest["candidateSources"]}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
