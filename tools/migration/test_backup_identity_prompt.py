"""Exercise the owner prompt with disposable files and a private child process."""

import contextlib
import getpass
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


CLI = Path(__file__).with_name("verify_backup_identity.py")


class PromptTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.archive = Path(scratch.name) / "private archive"
        self.identity = Path(scratch.name) / "private identity"
        self.archive.touch()
        self.identity.touch()
        self.args = ["--archive", str(self.archive), "--identity", str(self.identity)]

    def test_unattended_cli_rejects_pipes_and_null_device(self):
        for source in (subprocess.PIPE, subprocess.DEVNULL):
            with self.subTest(source=source):
                result = subprocess.run([sys.executable, "-B", str(CLI), *self.args],
                                        stdin=source, capture_output=True, timeout=10)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(b"terminal", result.stderr.lower())
                self.assertNotIn(b"private", result.stderr)

    def test_argument_diagnostic_hides_values(self):
        result = subprocess.run([sys.executable, "-B", str(CLI), *self.args, "private-extra"],
                                capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 1)
        self.assertNotIn(b"private", result.stderr)

    def invoke(self, cargo_messages, prompt, cargo_status=0):
        import verify_backup_identity as verifier

        events = []
        run = subprocess.run

        def run_process(args, **kwargs):
            if args[0] != "cargo":
                events.append("verify")
                return run(args, **kwargs)
            events.append("build")
            self.assertEqual(args[1:4], ["build", "--offline", "--locked"])
            self.assertEqual(Path(args[args.index("--manifest-path") + 1]).resolve(),
                             CLI.resolve().parents[2] / "src-tauri" / "Cargo.toml")
            self.assertEqual(args[args.index("--example") + 1], "verify_backup_identity")
            self.assertIn("--message-format=json", args)
            self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
            output = b"\n".join(json.dumps(item).encode() for item in cargo_messages)
            result = subprocess.CompletedProcess(args, cargo_status, stdout=output)
            if kwargs.get("check"):
                result.check_returncode()
            return result

        def prompt_owner(*args, **kwargs):
            events.append("prompt")
            return prompt(*args, **kwargs)

        output = io.StringIO()
        with (patch.object(verifier, "has_interactive_input", return_value=True),
              patch.object(subprocess, "run", side_effect=run_process),
              patch.object(getpass, "getpass", side_effect=prompt_owner),
              contextlib.redirect_stdout(output), contextlib.redirect_stderr(output)):
            status = verifier.main(self.args)
        for marker in ("private archive", "private identity", "private output", "private error",
                       "private dummy"):
            self.assertNotIn(marker, output.getvalue())
        return status, events

    @staticmethod
    def artifact(kind="example", name="verify_backup_identity", executable=sys.executable):
        return {"reason": "compiler-artifact", "target": {"kind": [kind], "name": name},
                "executable": executable}

    def test_only_named_example_runs_with_literal_utf8_on_its_private_pipe(self):
        # With Python as the Cargo artifact, the named archive is our test child.
        self.archive.write_text(
            "import os, sys\n"
            "assert len(sys.argv) == 2 and os.path.isfile(sys.argv[1])\n"
            "value = sys.stdin.buffer.read()\n"
            "print('private output'); print('private error', file=sys.stderr)\n"
            "assert value == bytes.fromhex('202065cc8120f09f9a802020')\n"
            "sys.exit(int(open(sys.argv[1]).read()))\n", encoding="ascii")
        # Windows getwch returns UTF-16 code units, including surrogate pairs.
        rocket = "\ud83d\ude80" if os.name == "nt" else "\U0001f680"
        messages = [self.artifact(kind="bin", executable=str(self.identity)),
                    self.artifact(name="other", executable=str(self.identity)),
                    self.artifact(executable=None), self.artifact()]
        for child, expected in ((0, 0), (2, 2), (1, 1), (73, 1)):
            with self.subTest(child=child):
                self.identity.write_text(str(child), encoding="ascii")
                self.assertEqual(self.invoke(messages, lambda *_: "  e\u0301 " + rocket + "  "),
                                 (expected, ["build", "prompt", "verify"]))

    def test_missing_inputs_and_failed_build_never_prompt(self):
        for messages, status in (([self.artifact()], 1), ([self.artifact(kind="lib")], 0)):
            self.assertEqual(self.invoke(messages, self.fail, status), (1, ["build"]))
        self.identity.unlink()
        self.assertEqual(self.invoke([], self.fail), (1, []))

    def test_insecure_fallback_refuses_to_read(self):
        stream = io.StringIO("private dummy\n")
        with patch.object(sys, "stdin", stream):
            self.assertEqual(self.invoke([self.artifact()], getpass.fallback_getpass),
                             (1, ["build", "prompt"]))
        self.assertEqual(stream.tell(), 0)


if __name__ == "__main__":
    unittest.main()
