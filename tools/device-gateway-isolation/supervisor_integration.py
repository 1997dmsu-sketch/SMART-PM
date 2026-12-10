"""Build-time, exact-baseline patch; no SDK/runtime actions occur on import."""

import ast
import hashlib
from pathlib import Path
import re


BASELINE_SHA256 = "3ce5639e8a3551b6615e1a8c641a1ec93119ed75a8475224f006b8e1c048429e"


def _replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError("SUPERVISOR_PATCH_ANCHOR_MISMATCH")
    return source.replace(old, new, 1)


def apply(source: str) -> str:
    """Embed a provisional metadata budget into the verified supervisor source.

    The generated source imports only standard-library modules; it does not
    import this build tool or a new runtime package. No existing finally cleanup,
    namespace guard, resource limit, signal classifier or startup license scan is
    removed. Budget stops use distinct wrapper exit 24, not a native exit code.
    """
    if (not isinstance(source, str)
            or hashlib.sha256(source.encode("utf-8")).hexdigest() != BASELINE_SHA256):
        raise ValueError("SUPERVISOR_BASELINE_PIN_MISMATCH")
    original = ast.parse(source)
    budget_source = Path(__file__).with_name("log_budget.py").read_text(encoding="utf-8")
    ast.parse(budget_source)
    source = _replace_once(source, "E=None\n", "E=None\n\n# BEGIN SMARTPM METADATA LOG BUDGET\n"
                           + budget_source.rstrip() + "\n# END SMARTPM METADATA LOG BUDGET\n")
    source = _replace_once(source, "    try:\n        baseline=native_baseline()\n",
                           "    log_budget=None\n    try:\n"
                           "        log_budget=LogBudget(APP,E,os.getuid())\n"
                           "        summary['logBudgetPolicy']=log_budget.policy()\n"
                           "        summary['logBudget']=log_budget.check('PRE_START')\n"
                           "        baseline=native_baseline()\n")
    source = _replace_once(source, "        libs=':'.join(str(APP/x)",
                           "        log_budget.bind_stdio([stream.fileno() for stream in streams])\n"
                           "        summary['logBudget']=log_budget.check('PRE_START')\n"
                           "        libs=':'.join(str(APP/x)")
    pattern = re.compile(r"(?m)^( +)(if startup_license_scan\(baseline,streams\):)")
    source, count = pattern.subn(lambda match: match[1]
                                + "summary['logBudget']=log_budget.check('STARTUP')\n"
                                + match.group(0), source)
    if count != 4:
        raise ValueError("SUPERVISOR_LICENSE_SCAN_ANCHOR_MISMATCH")
    source = _replace_once(source, "        summary.update(ready=True,phase='manual_window'",
                           "        summary['logBudget']=log_budget.check('READY')\n"
                           "        summary.update(ready=True,phase='manual_window'")
    source = _replace_once(source,
                           "            if guard.poll() is not None:raise RuntimeError('GUARD_EXITED_DURING_WINDOW')\n",
                           "            if guard.poll() is not None:raise RuntimeError('GUARD_EXITED_DURING_WINDOW')\n"
                           "            summary['logBudget']=log_budget.check('READY')\n")
    source = _replace_once(source, "    except Exception as error:\n        summary.update(errorType=type(error).__name__",
                           "    except LogBudgetError as error:\n"
                           "        rc=24\n"
                           "        summary.update(errorType='LogBudgetError',reasonCode=error.code,\n"
                           "            logBudgetStop=True,logBudgetLastCheckPhase=log_budget.last_phase if log_budget else None,\n"
                           "            logBudgetPolicyProvisional=True,pollingDoesNotPreventBurstLimit=True)\n"
                           "        return rc\n"
                           "    except Exception as error:\n        summary.update(errorType=type(error).__name__")
    patched = ast.parse(source)
    before = next(node for node in original.body if isinstance(node, ast.FunctionDef) and node.name == "admin_main")
    after = next(node for node in patched.body if isinstance(node, ast.FunctionDef) and node.name == "admin_main")
    before_finally = next(node for node in reversed(before.body) if isinstance(node, ast.Try) and node.finalbody).finalbody
    after_finally = next(node for node in reversed(after.body) if isinstance(node, ast.Try) and node.finalbody).finalbody
    if ast.dump(ast.Module(body=before_finally, type_ignores=[])) != ast.dump(ast.Module(body=after_finally, type_ignores=[])):
        raise ValueError("SUPERVISOR_CLEANUP_CHANGED")
    return source
