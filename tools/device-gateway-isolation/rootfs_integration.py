"""Embed the generic backing-tree implementation into a reviewed manager.

The caller verifies its private input source pin. This transformer has no SDK,
network, service or private-artifact dependency and performs no deployment.
"""
import ast
from pathlib import Path


def apply(source: str) -> str:
    tree = ast.parse(source)
    functions = {node.name: node for node in tree.body if isinstance(node, ast.FunctionDef)}
    required = {"rootfs_check", "rootfs_create", "registry", "stage", "snapshots_check"}
    if (not required <= set(functions) or source.count("# ROOTFS_LAYOUT_V2_EMBEDDED")
            or sum(isinstance(n, ast.FunctionDef) and n.name in required for n in tree.body) != len(required)):
        raise ValueError("ROOTFS_INTEGRATION_BASELINE_MISMATCH")
    replacements = []
    lines = source.splitlines(keepends=True)
    def replace_function(name, transform):
        node = functions[name]
        original = "".join(lines[node.lineno - 1:node.end_lineno])
        updated = transform(original)
        if updated == original:
            raise ValueError("ROOTFS_INTEGRATION_BASELINE_MISMATCH")
        replacements.append((node.lineno - 1, node.end_lineno, updated.rstrip() + "\n"))
    def once(text, old, new):
        if text.count(old) != 1:
            raise ValueError("ROOTFS_INTEGRATION_BASELINE_MISMATCH")
        return text.replace(old, new)
    implementation = Path(__file__).with_name("rootfs_layout.py").read_text(encoding="utf-8")
    ast.parse(implementation)
    replace_function("rootfs_check", lambda _: "# ROOTFS_LAYOUT_V2_EMBEDDED\n" + implementation
                     + "\n\ndef rootfs_check(expected_identity=None):\n"
                       "    return check_rootfs_layout(ROOTFS, ROOT_MARKER, expected_identity)\n")
    replace_function("rootfs_create", lambda _: "def rootfs_create():\n"
                     "    return create_rootfs_layout(ROOTFS, ROOT_MARKER)\n")
    def registry(text):
        text = once(text, '"anchor_pid", "anchor_start_ticks"}',
                    '"anchor_pid", "anchor_start_ticks", "rootfs_identity"}')
        text = once(text, '"smartpm-registration-owned-units-v1"', '"smartpm-registration-owned-units-v2"')
        return once(text, "    window = validate_window(",
                    '    validate_rootfs_identity(value["rootfs_identity"], ROOT_MARKER)\n'
                    "    window = validate_window(")
    replace_function("registry", registry)
    replace_function("snapshots_check", lambda text: once(text, "    rootfs_check()",
                                                        '    rootfs_check(value["rootfs_identity"])'))
    def stage(text):
        text = once(text, "    rootfs_create()", "    rootfs_identity = rootfs_create()")
        text = once(text, '"smartpm-registration-owned-units-v1"', '"smartpm-registration-owned-units-v2"')
        return once(text, '"anchor_pid": gates["anchorPID"], "anchor_start_ticks": gates["anchorStartTicks"]}',
                    '"anchor_pid": gates["anchorPID"], "anchor_start_ticks": gates["anchorStartTicks"],\n'
                    '             "rootfs_identity": rootfs_identity}')
    replace_function("stage", stage)
    for start, end, text in sorted(replacements, reverse=True):
        lines[start:end] = [text]
    result = "".join(lines)
    ast.parse(result)
    return result
