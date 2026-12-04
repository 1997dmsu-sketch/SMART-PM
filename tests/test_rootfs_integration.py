import ast
from pathlib import Path
import unittest

from test_rootfs_layout import FakeLinux, load_tool


SOURCE = '''
ROOT_MARKER = b"synthetic sandbox marker\\n"
def rootfs_check():
    return "old tree"
def rootfs_create():
    return "old create"
def registry():
    value = REGISTRY_VALUE
    keys = {"anchor_pid", "anchor_start_ticks"}
    if value["schema"] != "smartpm-registration-owned-units-v1":
        raise ValueError("wrong schema")
    window = validate_window({})
    return value, "synthetic expected units"
def snapshots_check(value, gates):
    rootfs_check()
def stage(manager_sha):
    rootfs_create()
    value = {"schema": "smartpm-registration-owned-units-v1", "anchor_pid": gates["anchorPID"], "anchor_start_ticks": gates["anchorStartTicks"]}
    return value
def close_owned(value, expected):
    return "only owned units closed"
def cleanup():
    value, expected = registry()
    return close_owned(value, expected)
'''


class RootfsIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.integration = load_tool("rootfs_integration")
        self.updated = self.integration.apply(SOURCE)

    def test_embedding_has_no_runtime_module_dependency(self):
        self.assertIn("def create_rootfs_layout(", self.updated)
        self.assertNotIn("import rootfs_layout", self.updated)
        namespace = {"__name__": "definitions_only"}
        exec(compile(self.updated, "synthetic-manager", "exec"), namespace)
        fs = FakeLinux()
        namespace["_rf_os"] = fs
        namespace["ROOTFS"] = "/sandbox/new-root"
        identity = namespace["rootfs_create"]()
        self.assertEqual(namespace["rootfs_check"](identity), identity)

    def test_registry_v2_validation_does_not_require_live_rootfs_or_unexpired_window(self):
        namespace = {"__name__": "definitions_only"}
        exec(compile(self.updated, "synthetic-manager", "exec"), namespace)
        fs = FakeLinux()
        namespace["_rf_os"] = fs
        identity = namespace["create_rootfs_layout"]("/sandbox/new-root", namespace["ROOT_MARKER"])
        namespace["REGISTRY_VALUE"] = {"schema": "smartpm-registration-owned-units-v2", "rootfs_identity": identity}
        namespace["validate_window"] = lambda value: {"expired": True}
        namespace["check_rootfs_layout"] = lambda *a: self.fail("cleanup read a live rootfs")
        namespace["_rf_os"] = object()
        self.assertEqual(namespace["cleanup"](), "only owned units closed")

    def test_stage_and_active_check_use_registered_identity(self):
        tree = ast.parse(self.updated)
        stage = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "stage")
        snapshot = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "snapshots_check")
        self.assertIn("rootfs_identity = rootfs_create()", ast.unparse(stage))
        self.assertIn("'rootfs_identity': rootfs_identity", ast.unparse(stage))
        self.assertIn("rootfs_check(value['rootfs_identity'])", ast.unparse(snapshot))

    def test_cleanup_logic_is_unchanged_and_old_or_double_application_is_rejected(self):
        for name in ("cleanup", "close_owned"):
            old = next(n for n in ast.parse(SOURCE).body if isinstance(n, ast.FunctionDef) and n.name == name)
            new = next(n for n in ast.parse(self.updated).body if isinstance(n, ast.FunctionDef) and n.name == name)
            self.assertEqual(ast.dump(old), ast.dump(new))
        with self.assertRaisesRegex(ValueError, "ROOTFS_INTEGRATION_BASELINE_MISMATCH"):
            self.integration.apply(self.updated)
        with self.assertRaisesRegex(ValueError, "ROOTFS_INTEGRATION_BASELINE_MISMATCH"):
            self.integration.apply(SOURCE.replace('"anchor_pid", "anchor_start_ticks"}', '"unsupported"}'))


if __name__ == "__main__":
    unittest.main()
