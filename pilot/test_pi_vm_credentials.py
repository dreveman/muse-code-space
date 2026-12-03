import contextlib
import io
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))
import fetch_pi_vm_credential


class FetchPiVmCredentialTests(unittest.TestCase):
    def _run_with_helper(self, helper_source: str, argv: list[str]) -> tuple[int, str, str]:
        with tempfile.TemporaryDirectory() as helper_dir:
            with open(os.path.join(helper_dir, "dynamic_credentials.py"), "w", encoding="utf-8") as handle:
                handle.write(helper_source)
            out = io.StringIO()
            err = io.StringIO()
            old_path = list(sys.path)
            sys.modules.pop("dynamic_credentials", None)
            try:
                with mock.patch.object(fetch_pi_vm_credential, "HELPER_DIRS", (helper_dir,)), \
                     mock.patch.object(sys, "argv", ["fetch_pi_vm_credential.py", *argv]), \
                     contextlib.redirect_stdout(out), \
                     contextlib.redirect_stderr(err):
                    rc = fetch_pi_vm_credential.main()
            finally:
                sys.path[:] = old_path
                sys.modules.pop("dynamic_credentials", None)
            return rc, out.getvalue(), err.getvalue()

    def test_returns_clean_surrogate_and_suppresses_helper_stdout_and_stderr(self):
        helper = (
            "import sys\n"
            "print('import stdout noise')\n"
            "def dynamic_credential_entry(name):\n"
            "    print('call stdout noise')\n"
            "    print('call stderr noise', file=sys.stderr)\n"
            "    return {'surrogate': '  hsurr:test-token-123  '}\n"
        )
        rc, out, err = self._run_with_helper(helper, ["custom.openai"])
        self.assertEqual(rc, 0)
        self.assertEqual(out, "hsurr:test-token-123\n")
        self.assertEqual(err, "")

    def test_rejects_legacy_meta_credential_and_invalid_names(self):
        helper = "def dynamic_credential_entry(name):\n    return {'surrogate': 'hsurr:should-not-run'}\n"
        for argv in ([], ["openai"], ["custom.meta-model-api"], ["custom.bad/name"]):
            rc, out, err = self._run_with_helper(helper, argv)
            self.assertEqual(rc, 1)
            self.assertEqual(out, "")
            self.assertEqual(err, "")

    def test_fails_closed_on_missing_or_non_surrogate_value(self):
        for value in ("", "hsurr:", "sk-real-secret", None):
            helper = f"def dynamic_credential_entry(name):\n    return {{'surrogate': {value!r}}}\n"
            rc, out, err = self._run_with_helper(helper, ["custom.anthropic"])
            self.assertEqual(rc, 1)
            self.assertEqual(out, "")
            self.assertEqual(err, "")


if __name__ == "__main__":
    unittest.main()
