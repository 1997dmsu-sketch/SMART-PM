"""Synthetic-only builder checks; no private deployment inputs or services."""
import ast
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


TOOL = Path(__file__).resolve().parents[1] / "tools/device-gateway-isolation/build_candidate.py"
SPEC = importlib.util.spec_from_file_location("candidate_builder_test_target", TOOL)
builder = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(builder)


class CandidateBuilderTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.baseline = self.root / "baseline"
        self.baseline.mkdir()
        self.output = self.root / "built"
        self.supervisor = b"raise RuntimeError('candidate source must never execute')\n"
        self.old_supervisor_pin = hashlib.sha256(self.supervisor).hexdigest()
        # A historical hash intentionally equals the current old pin: a global
        # replacement would corrupt it. Unicode also exercises AST byte offsets.
        self.manager = (
            "# non-ASCII fixture: \u03bb\n"
            "raise RuntimeError('manager source must never execute')\n"
            "CORE_PINS = {'supervise-admin.py': '" + self.old_supervisor_pin + "'}\n"
            "HISTORICAL_ACCESS_PINS = {'supervise-admin.py': '" + self.old_supervisor_pin + "'}\n"
            "def registry():\n    return 'smartpm-registration-owned-units-v1'\n"
            "def stage():\n    return 'smartpm-registration-owned-units-v1'\n"
        ).encode("utf-8")
        self.prepare = b"raise RuntimeError('prepare source must never execute')\n"
        self.original = {"manage-registration.py": self.manager,
                         "supervise-admin.py": self.supervisor,
                         "prepare-admin.py": self.prepare}
        for name, raw in self.original.items():
            (self.baseline / name).write_bytes(raw)
        self.pins = {name: builder.sha(raw) for name, raw in self.original.items()}
        self.snapshot = {name: ("# public fixture " + name + "\n").encode()
                         for name in builder.INTEGRATION_FILES}
        self.transforms = {"rootfs": lambda source: source.replace("owned-units-v1", "owned-units-v2"),
                           "supervisor": lambda source: source + "# generic budget integration\n"}
        self.addCleanup(patch.stopall)
        patch.object(builder, "BASELINE_PINS", self.pins).start()
        patch.object(builder, "_integration_snapshot", return_value=self.snapshot).start()
        patch.object(builder, "_load_transformers", return_value=self.transforms).start()

    def unchanged(self):
        self.assertEqual(set(os.listdir(self.baseline)), set(self.original))
        self.assertEqual({name: (self.baseline / name).read_bytes() for name in self.original}, self.original)

    def rejected_without_output(self, expected=None):
        with self.assertRaises(builder.BuildError) as error:
            builder.build_candidate(self.baseline, self.output)
        if expected:
            self.assertEqual(str(error.exception), expected)
        self.assertFalse(os.path.lexists(self.output))
        self.unchanged()

    def test_success_preserves_baseline_and_updates_only_current_reference(self):
        manifest = builder.build_candidate(self.baseline, self.output)
        self.unchanged()
        self.assertEqual((self.output / "prepare-admin.py").read_bytes(), self.prepare)
        new_supervisor = (self.output / "supervise-admin.py").read_bytes()
        self.assertNotEqual(new_supervisor, self.supervisor)
        manager = (self.output / "manage-registration.py").read_text(encoding="utf-8")
        tree = ast.parse(manager)
        dictionaries = {node.targets[0].id: ast.literal_eval(node.value)
                        for node in tree.body if isinstance(node, ast.Assign)}
        self.assertEqual(dictionaries["CORE_PINS"]["supervise-admin.py"], builder.sha(new_supervisor))
        self.assertEqual(dictionaries["HISTORICAL_ACCESS_PINS"]["supervise-admin.py"], self.old_supervisor_pin)
        self.assertEqual(manifest["historicalSupervisorReferencesPreserved"], 1)
        self.assertTrue(manifest["candidateOnly"])
        self.assertTrue(manifest["freshIsolationCycleRequired"])
        self.assertFalse(manifest["activeControlReplacementAllowed"])
        self.assertFalse(manifest["currentPinOrRegistryWritten"])
        self.assertEqual(manifest["registrationRegistrySchema"], "smartpm-registration-owned-units-v2")
        self.assertEqual(json.loads((self.output / "manifest.json").read_bytes()), manifest)
        for name in builder.SOURCES:
            raw = (self.output / name).read_bytes()
            self.assertEqual(manifest["candidateSources"][name]["sha256"], builder.sha(raw))
            ast.parse(raw)
            self.assertTrue((self.output / "diffs" / (name + ".diff")).exists())
        self.assertEqual((self.output / "diffs/prepare-admin.py.diff").read_bytes(), b"")
        self.assertNotIn(str(self.baseline), json.dumps(manifest))

    def test_each_baseline_pin_is_enforced_before_output(self):
        for name in builder.SOURCES:
            with self.subTest(name=name):
                path = self.baseline / name
                path.write_bytes(self.original[name] + b"# changed\n")
                with self.assertRaisesRegex(builder.BuildError, "^BASELINE_PIN_MISMATCH$"):
                    builder.build_candidate(self.baseline, self.output)
                self.assertFalse(self.output.exists())
                path.write_bytes(self.original[name])
                self.unchanged()

    def test_extra_baseline_file_is_not_copied(self):
        extra = self.baseline / "unreviewed.txt"
        extra.write_bytes(b"synthetic extra")
        with self.assertRaisesRegex(builder.BuildError, "^EXACT_THREE_BASELINE_FILES_REQUIRED$"):
            builder.build_candidate(self.baseline, self.output)
        self.assertFalse(self.output.exists())
        self.assertEqual(extra.read_bytes(), b"synthetic extra")

    def test_existing_output_directory_and_file_are_preserved(self):
        self.output.mkdir()
        marker = self.output / "existing.txt"
        marker.write_bytes(b"keep")
        with self.assertRaisesRegex(builder.BuildError, "^OUTPUT_MUST_NOT_EXIST$"):
            builder.build_candidate(self.baseline, self.output)
        self.assertEqual(marker.read_bytes(), b"keep")
        other = self.root / "existing-file"
        other.write_bytes(b"keep-file")
        with self.assertRaises(builder.BuildError):
            builder.build_candidate(self.baseline, other)
        self.assertEqual(other.read_bytes(), b"keep-file")
        self.unchanged()

    def test_baseline_itself_and_nested_output_are_rejected(self):
        with self.assertRaises(builder.BuildError):
            builder.build_candidate(self.baseline, self.baseline)
        with self.assertRaisesRegex(builder.BuildError, "^OUTPUT_INSIDE_BASELINE_REJECTED$"):
            builder.build_candidate(self.baseline, self.baseline / "nested")
        self.unchanged()

    def test_output_inside_public_worktree_is_rejected(self):
        with patch.object(builder, "PUBLIC_WORKTREE", self.root):
            self.rejected_without_output("PRIVATE_OUTPUT_INSIDE_PUBLIC_WORKTREE_REJECTED")

    def test_relative_and_parent_traversal_paths_are_rejected(self):
        with self.assertRaises(builder.BuildError):
            builder.build_candidate(Path("relative"), self.output)
        with self.assertRaises(builder.BuildError):
            builder.build_candidate(self.baseline, self.root / "missing" / ".." / "built")
        self.assertFalse(self.output.exists())
        self.unchanged()

    def symlink(self, target, link, is_directory=False):
        try:
            link.symlink_to(target, target_is_directory=is_directory)
        except (OSError, NotImplementedError):
            self.skipTest("symlink creation is unavailable on this platform/account")

    def test_symlink_baseline_and_output_parent_are_rejected(self):
        alias = self.root / "alias"
        self.symlink(self.baseline, alias, True)
        with self.assertRaises(builder.BuildError):
            builder.build_candidate(alias, self.output)
        with self.assertRaises(builder.BuildError):
            builder.build_candidate(self.baseline, alias / "new")
        self.unchanged()

    def test_symlink_source_is_rejected_without_touching_target(self):
        source = self.baseline / "prepare-admin.py"
        saved = self.root / "saved-prepare"
        source.rename(saved)
        self.symlink(saved, source)
        with self.assertRaises(builder.BuildError):
            builder.build_candidate(self.baseline, self.output)
        self.assertEqual(saved.read_bytes(), self.prepare)
        self.assertFalse(self.output.exists())

    def test_hardlinked_source_is_rejected(self):
        alias = self.root / "prepare-alias"
        try:
            os.link(self.baseline / "prepare-admin.py", alias)
        except (OSError, NotImplementedError):
            self.skipTest("hard links unavailable")
        self.rejected_without_output("ORDINARY_SINGLE_LINK_SOURCE_REQUIRED")
        self.assertEqual(alias.read_bytes(), self.prepare)

    def test_reparse_flag_is_rejected_even_without_symlink_mode(self):
        class Reparse:
            st_mode = 0o40755
            st_file_attributes = 0x400
        self.assertTrue(builder._reparse(Reparse()))

    def test_transformer_failure_or_unchanged_supervisor_creates_no_output(self):
        def failure(_):
            raise ValueError("source text must not be exposed")
        self.transforms["rootfs"] = failure
        self.rejected_without_output("PUBLIC_TRANSFORMER_REJECTED_BASELINE")
        self.transforms["rootfs"] = lambda source: source.replace("owned-units-v1", "owned-units-v2")
        self.transforms["supervisor"] = lambda source: source
        self.rejected_without_output("SUPERVISOR_CHANGE_REQUIRED")

    def test_old_registry_schema_is_rejected(self):
        self.transforms["rootfs"] = lambda source: source
        self.rejected_without_output("REGISTRY_V2_REQUIRED")

    def test_invalid_transformed_python_creates_no_output(self):
        self.transforms["rootfs"] = lambda _: "def broken(:\n"
        self.rejected_without_output("CANDIDATE_PYTHON_REJECTED")

    def test_ambiguous_or_other_runtime_supervisor_pin_is_rejected(self):
        original = self.transforms["rootfs"]
        for extra in ("CORE_PINS = {}\n", "OTHER_RUNTIME_PIN = '" + self.old_supervisor_pin + "'\n"):
            with self.subTest(extra=extra):
                self.transforms["rootfs"] = lambda source, extra=extra: original(source) + extra
                self.rejected_without_output()

    def test_public_transformer_change_during_build_is_rejected(self):
        changed = {**self.snapshot, "log_budget.py": b"# changed public dependency\n"}
        with patch.object(builder, "_integration_snapshot", side_effect=[self.snapshot, changed]):
            self.rejected_without_output("PUBLIC_INTEGRATION_CHANGED")

    def test_failed_write_preserves_partial_output_and_baseline(self):
        actual = builder._write_new
        calls = []
        def write(directory, name, raw, guard):
            calls.append(name)
            if len(calls) == 2:
                raise builder.BuildError("SYNTHETIC_WRITE_FAILURE")
            return actual(directory, name, raw, guard)
        with patch.object(builder, "_write_new", side_effect=write):
            with self.assertRaisesRegex(builder.BuildError, "^SYNTHETIC_WRITE_FAILURE$"):
                builder.build_candidate(self.baseline, self.output)
        self.assertTrue((self.output / "manage-registration.py").exists())
        self.assertFalse((self.output / "manifest.json").exists())
        self.unchanged()
        with self.assertRaisesRegex(builder.BuildError, "^OUTPUT_MUST_NOT_EXIST$"):
            builder.build_candidate(self.baseline, self.output)

    def test_cli_error_does_not_echo_private_paths_or_source(self):
        self.transforms["rootfs"] = lambda _: (_ for _ in ()).throw(ValueError("synthetic private material"))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = builder.main(["--baseline-dir", str(self.baseline), "--output-dir", str(self.output)])
        self.assertEqual(code, 2)
        self.assertNotIn("synthetic private material", out.getvalue())
        self.assertNotIn(str(self.baseline), out.getvalue())
        self.assertFalse(self.output.exists())
        self.unchanged()


if __name__ == "__main__":
    unittest.main()
