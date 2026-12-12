#!/usr/bin/env python3
"""Backward-compatible CLI shim delegating to council_dispatch.py."""
from __future__ import annotations

import sys
from council_dispatch import main

if __name__ == "__main__":
    sys.exit(main())
