#!/usr/bin/env python3
"""Check Secure Vault issuance by exit status only. Never print a surrogate."""

import contextlib
import os
import re
import sys

HELPER_DIRS = (
    "/opt/muse/skills/custom-connector-setup/bin",
    "/opt/hatch/workflow-skills/custom-connector-setup/bin",
    "/opt/hatch/skills/skill-creator/bin",
)


def main() -> int:
    if len(sys.argv) != 2 or not re.fullmatch(r"custom\.[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", sys.argv[1]):
        return 1
    if sys.argv[1] == "custom.meta-model-api":
        return 1
    path = next((d for d in HELPER_DIRS if os.path.isfile(os.path.join(d, "dynamic_credentials.py"))), None)
    if path is None:
        return 1
    sys.path.insert(0, path)
    try:
        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            from dynamic_credentials import dynamic_credential_entry
            entry = dynamic_credential_entry(sys.argv[1])
            value = entry.get("surrogate") if isinstance(entry, dict) else None
            return 0 if isinstance(value, str) and value.strip().startswith("hsurr:") and len(value.strip()) > 6 else 1
    except Exception:
        return 1


if __name__ == "__main__":
    sys.exit(main())
