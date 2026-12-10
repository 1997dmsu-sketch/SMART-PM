"""Pure source transformation and synthetic control-flow tests; no SDK executes."""

import ast
import hashlib
import importlib.util
from pathlib import Path
import types
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "smartpm_test_supervisor_integration",
    ROOT / "tools/device-gateway-isolation/supervisor_integration.py")
INTEGRATION = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INTEGRATION)


# A wholly synthetic shape containing the strict transformer's control-flow
# anchors. The real baseline pin is replaced only inside a unit-test context.
# The real private baseline is separately built/compiled without running it.
SYNTHETIC = '''import os
import pathlib
import signal
import time
APP=pathlib.PurePosixPath('/app')
E=None

def admin_main():
    global E
    E=APP/'private'
    summary={'ready':False,'stopped':False,'wrapperExitCode':23}
    requested=[False]
    service=guard=None;lock=None;streams=[];rc=23;license_required=False
    try:
        baseline=native_baseline()
        streams.extend(new_streams())
        libs=':'.join(str(APP/x) for x in ('',))
        service=launch_service()
        if startup_license_scan(baseline,streams):license_required=True;return 21
        guard=launch_guard()
        if startup_license_scan(baseline,streams):license_required=True;return 21
        if startup_license_scan(baseline,streams):license_required=True;return 21
        if startup_license_scan(baseline,streams):license_required=True;return 21
        isolated_guards();summary['processMetadata']=members_safe()
        summary.update(ready=True,phase='manual_window',startupLicensePatternMatched=False)
        save_status(summary)
        next_isolation_check=0.0
        while not requested[0] and time.time()<WINDOW['expires_at']:
            if guard.poll() is not None:raise RuntimeError('GUARD_EXITED_DURING_WINDOW')
            if time.monotonic()>=next_isolation_check:
                isolated_guards();summary['processMetadata']=members_safe()
                next_isolation_check=time.monotonic()+5
            time.sleep(1)
        rc=0
        return rc
    except Exception as error:
        summary.update(errorType=type(error).__name__,reasonCode=str(error))
        return rc
    finally:
        summary.update(ready=False,phase='cleanup',wrapperExitCode=rc)
        summary['guardCleanup']=bounded_parent_cleanup(guard,signal.SIGQUIT)
        summary['gatewayDirectParentCleanup']=bounded_parent_cleanup(service)
        for stream in streams:stream.close()
        summary.update(stopped=True,phase='supervisor_finished',stateRetained=True)
        save_status(summary)
'''


def transform():
    with patch.object(INTEGRATION, "BASELINE_SHA256", hashlib.sha256(SYNTHETIC.encode()).hexdigest()):
        return INTEGRATION.apply(SYNTHETIC)


class IntegrationTests(unittest.TestCase):
    def test_unverified_or_repeated_source_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "SUPERVISOR_BASELINE_PIN_MISMATCH"):
            INTEGRATION.apply(SYNTHETIC)
        candidate = transform()
        with self.assertRaisesRegex(ValueError, "SUPERVISOR_BASELINE_PIN_MISMATCH"):
            INTEGRATION.apply(candidate)

    def test_embedded_source_is_stdlib_only_and_has_no_runtime_module_dependency(self):
        candidate = transform()
        tree = ast.parse(candidate)
        imports = {alias.name for node in tree.body if isinstance(node, ast.Import) for alias in node.names}
        self.assertLessEqual(imports, {"os", "pathlib", "signal", "time", "posixpath", "stat"})
        self.assertNotIn("from log_budget", candidate)
        self.assertNotIn("setrlimit", candidate)
        self.assertNotIn("Restart=", candidate)
        self.assertNotIn("subprocess.Popen", candidate)
        compile(candidate, "<synthetic-supervisor>", "exec")

    def test_finally_and_license_calls_remain_unchanged(self):
        original, candidate = ast.parse(SYNTHETIC), ast.parse(transform())
        functions = [next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "admin_main")
                     for tree in (original, candidate)]
        finals = [next(node for node in reversed(function.body) if isinstance(node, ast.Try)).finalbody
                  for function in functions]
        self.assertEqual(ast.dump(ast.Module(body=finals[0], type_ignores=[])),
                         ast.dump(ast.Module(body=finals[1], type_ignores=[])))
        for function in functions:
            calls = [node for node in ast.walk(function) if isinstance(node, ast.Call)
                     and isinstance(node.func, ast.Name) and node.func.id == "startup_license_scan"]
            self.assertEqual(len(calls), 4)
        ready_loop = next(node for node in ast.walk(functions[1]) if isinstance(node, ast.While))
        self.assertFalse(any(isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                             and node.func.id in {"startup_license_scan", "native_baseline"}
                             for node in ast.walk(ready_loop)))

    def run_synthetic(self, failure_phase=None):
        tree = ast.parse(transform())
        function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "admin_main")
        error_class = type("LogBudgetError", (RuntimeError,), {})
        events, statuses = [], []

        class Budget:
            last_phase = None
            ready_checks = 0

            def __init__(self, *_args):
                events.append("budget-created")

            def policy(self):
                return {"provisional": True}

            def bind_stdio(self, descriptors):
                self.asserted = descriptors
                events.append("stdio-bound")

            def check(self, phase):
                self.last_phase = phase
                events.append("check:" + phase)
                if phase == "READY":
                    self.ready_checks += 1
                if phase == failure_phase and (phase != "READY" or self.ready_checks == 2):
                    error = error_class("LOG_BUDGET_FILE_SOFT_LIMIT")
                    error.code = "LOG_BUDGET_FILE_SOFT_LIMIT"
                    raise error
                return {"metadataOnly": True, "contentsRead": False}

        class Stream:
            def __init__(self, descriptor):
                self.descriptor = descriptor

            def fileno(self):
                return self.descriptor

            def close(self):
                events.append("stream-closed")

        class Clock:
            value = 0

            def time(self):
                return self.value

            def monotonic(self):
                return self.value

            def sleep(self, _delay):
                self.value += 1

        def cleanup(process, *_args):
            events.append("cleanup:" + (process.name if process else "none"))
            return {"requested": process is not None}

        def launch(name):
            events.append("launch:" + name)
            return types.SimpleNamespace(name=name, poll=lambda: None)

        namespace = {"APP": __import__("pathlib").PurePosixPath("/app"), "E": None,
                     "os": types.SimpleNamespace(getuid=lambda: 1001),
                     "signal": types.SimpleNamespace(SIGQUIT=3), "time": Clock(),
                     "WINDOW": {"expires_at": 1}, "LogBudget": Budget,
                     "LogBudgetError": error_class, "native_baseline": lambda: {},
                     "new_streams": lambda: [Stream(index) for index in range(4)],
                     "startup_license_scan": lambda *_args: False,
                     "launch_service": lambda: launch("service"),
                     "launch_guard": lambda: launch("guard"),
                     "isolated_guards": lambda: None, "members_safe": lambda: {},
                     "save_status": lambda value: statuses.append(dict(value)),
                     "bounded_parent_cleanup": cleanup}
        exec(compile(ast.Module(body=[function], type_ignores=[]), "<synthetic-admin-main>", "exec"), namespace)
        return namespace["admin_main"](), events, statuses

    def test_prestart_budget_refuses_before_any_process_launch_and_keeps_finally(self):
        code, events, statuses = self.run_synthetic("PRE_START")
        self.assertEqual(code, 24)
        self.assertFalse(any(event.startswith("launch:") for event in events))
        self.assertEqual(events.count("cleanup:none"), 2)
        self.assertEqual(statuses[-1]["reasonCode"], "LOG_BUDGET_FILE_SOFT_LIMIT")
        self.assertTrue(statuses[-1]["stopped"])
        self.assertEqual(statuses[-1]["wrapperExitCode"], 24)

    def test_ready_budget_stop_keeps_existing_cleanup_without_restart(self):
        code, events, statuses = self.run_synthetic("READY")
        self.assertEqual(code, 24)
        self.assertEqual(events.count("launch:service"), 1)
        self.assertEqual(events.count("launch:guard"), 1)
        self.assertIn("cleanup:guard", events)
        self.assertIn("cleanup:service", events)
        self.assertEqual(events.count("stream-closed"), 4)
        self.assertTrue(statuses[-1]["logBudgetStop"])
        self.assertTrue(statuses[-1]["pollingDoesNotPreventBurstLimit"])

    def test_under_budget_synthetic_cycle_keeps_normal_exit(self):
        code, events, statuses = self.run_synthetic()
        self.assertEqual(code, 0)
        self.assertIn("stdio-bound", events)
        self.assertTrue(statuses[-1]["stateRetained"])
        self.assertEqual(statuses[-1]["wrapperExitCode"], 0)


if __name__ == "__main__":
    unittest.main()
