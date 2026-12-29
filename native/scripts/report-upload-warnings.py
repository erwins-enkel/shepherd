#!/usr/bin/env python3
"""Show App Store Connect upload warnings from an altool log on the GitHub run.

Always exits 0 for a readable log: the build is already uploaded by then, so an
unrecognized log is reported as a warning of its own instead of failing the run.
"""
import os
from pathlib import Path
import re
import sys

WARNING = re.compile(r"WARN: \[altool\.[^\]]*\] (.+?)(?: \((\d+)\))?\s*$", re.MULTILINE)
COUNT = re.compile(r"(?:UPLOAD SUCCEEDED with no errors|No errors), (\d+|no) warnings?\b")


def escape(text):
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def report(log):
    """(title, text) for each upload warning, plus one if the log cannot be trusted."""
    found = [(f"App Store Connect {code}".rstrip(), text) for text, code in WARNING.findall(log)]
    counts = {0 if count == "no" else int(count) for count in COUNT.findall(log)}
    if counts != {len(found)}:
        stated = "/".join(map(str, sorted(counts))) or "no count"
        found.append((
            "App Store Connect",
            f"Could not read all upload warnings (altool reported {stated}, parsed {len(found)}). Check the upload log.",
        ))
    return found


if __name__ == "__main__":
    warnings = report(Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace"))
    for title, text in warnings:
        print(f"::warning title={title}::{escape(text)}")
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as target:
            target.writelines(f"\n- ⚠️ **{title}**: {text}\n" for title, text in warnings)
