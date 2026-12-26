#!/usr/bin/env python3
"""Shim — the direct-laptop tool moved to its own project.

Canonical location: ~/workspace/projects/direct-laptop/direct_laptop.py
(with safety.py: filter + audit log, README.md for the safety model).
This shim keeps the old path working for anything that still calls it.
"""
import os
import sys

PROJECT = os.path.expanduser("~/workspace/projects/direct-laptop")
sys.path.insert(0, PROJECT)

from direct_laptop import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
