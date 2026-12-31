"""ASan/UBSan and fail-closed patch-wiring regression for CVE-2025-9688."""

from pathlib import Path
import re
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
PATCH = ROOT / "build/patches/mupen64plus-is-viewer-bounds.patch"
BUILD = (ROOT / "core/build.sh").read_text()
HARNESS = ROOT / "tests/native/is_viewer_bounds.c"
TARGET_REL = Path("mupen64plus-core/src/device/cart/is_viewer.c")

FIXTURE_LINES = [f"/* line {i} */\n" for i in range(1, 55)] + [
    "    {\n",
    "        if (word > 0)\n",
    "        {\n",
    "            /* make sure we don't overflow the buffer */\n",
    "            if (is_viewer->buffer_pos + word > IS_BUFFER_SIZE)\n",
    "            {\n",
    "                /* reset buffer */\n",
    "                memset(is_viewer->output_buffer, 0, IS_BUFFER_SIZE);\n",
    "                is_viewer->buffer_pos = 0;\n",
    '                DebugMessage(M64MSG_WARNING, "IS64: prevented buffer overflow, cleared buffer");\n',
    "                return;\n",
    "            }\n",
]


def extract_if_expr(prefix: str) -> str:
    text = PATCH.read_text()
    lines = [ln[1:].strip() for ln in text.splitlines() if ln.startswith(prefix) and not ln.startswith(prefix * 3)]
    expr_lines: list[str] = []
    collecting = False
    for ln in lines:
        if ln.startswith("if ("):
            collecting = True
            expr_lines.append(ln[3:])
            if ln.endswith(")"):
                break
        elif collecting:
            expr_lines.append(ln)
            if ln.endswith(")"):
                break
    expr = " ".join(expr_lines).strip()
    assert expr.startswith("(") and expr.endswith(")"), f"Failed to parse guard expr from {prefix!r}: {expr!r}"
    return expr


def compile_and_run(workdir: Path, name: str, guard_expr: str) -> subprocess.CompletedProcess[str]:
    exe = workdir / name
    cmd = [
        "clang", "-std=c99", "-Wall", "-Wextra", "-Werror", "-g", "-O1",
        "-fsanitize=address,undefined", "-fno-omit-frame-pointer",
        f"-DKN_IS_VIEWER_GUARD_EXPR={guard_expr}",
        str(HARNESS), "-o", str(exe),
    ]
    built = subprocess.run(cmd, text=True, capture_output=True)
    if built.returncode != 0:
        raise AssertionError(f"clang failed:\n{built.stdout}{built.stderr}")
    env = {"ASAN_OPTIONS": "detect_leaks=0:halt_on_error=1", "UBSAN_OPTIONS": "halt_on_error=1"}
    return subprocess.run([str(exe)], text=True, capture_output=True, env=env)


class IsViewerBoundsTest(unittest.TestCase):
    def test_patched_guard_passes_asan_ubsan(self):
        guard = extract_if_expr("+")
        with tempfile.TemporaryDirectory(prefix="kn-isv-") as tmp:
            res = compile_and_run(Path(tmp), "patched", guard)
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            self.assertIn("PASS:", res.stdout)

    def test_unguarded_negative_control_fails(self):
        # K4 negative control: the unpatched arithmetic expression must fail under ASan/UBSan.
        unguarded = extract_if_expr("-")
        self.assertEqual(unguarded, "(is_viewer->buffer_pos + word > IS_BUFFER_SIZE)")
        with tempfile.TemporaryDirectory(prefix="kn-isv-neg-") as tmp:
            res = compile_and_run(Path(tmp), "unguarded", unguarded)
            self.assertNotEqual(res.returncode, 0, "Negative control unexpectedly passed")

    def test_core_build_wires_patch_fail_closed(self):
        self.assertIn('"mupen64plus-is-viewer-bounds.patch"', BUILD)
        self.assertRegex(BUILD, re.compile(r'git -C "\$\{MUPEN_DIR\}" apply --check "\$\{patch_file\}"'))
        self.assertRegex(BUILD, re.compile(r'require_nonempty_file "\$\{patch_file\}"'))

    def test_patch_applies_cleanly_and_fails_on_drift(self):
        with tempfile.TemporaryDirectory(prefix="kn-isv-git-") as tmp:
            repo = Path(tmp)
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            target = repo / TARGET_REL
            target.parent.mkdir(parents=True)
            target.write_text("".join(FIXTURE_LINES))
            subprocess.run(["git", "-C", str(repo), "apply", "--check", str(PATCH)], check=True)
            subprocess.run(["git", "-C", str(repo), "apply", str(PATCH)], check=True)
            subprocess.run(["git", "-C", str(repo), "apply", "--reverse", "--check", str(PATCH)], check=True)
            target.write_text("".join(FIXTURE_LINES).replace("buffer_pos + word > IS_BUFFER_SIZE", "0"))
            before = target.read_bytes()
            drift = subprocess.run(["git", "-C", str(repo), "apply", "--check", str(PATCH)], text=True, capture_output=True)
            self.assertNotEqual(drift.returncode, 0)
            self.assertEqual(target.read_bytes(), before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
