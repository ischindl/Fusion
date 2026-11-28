#!/usr/bin/env python3
"""Turns the stub's request log into one assertion-friendly line per request.

Columns: seq | method | path | enginePaused | contentLen | auth_ok
Ordering is preserved, which is what lets a test assert "PUT true happened before PUT false".
"""
import json
import sys

for seq, line in enumerate(open(sys.argv[1], encoding="utf-8"), start=1):
    line = line.strip()
    if not line:
        continue
    row = json.loads(line)
    body = row.get("body") or {}
    content = body.get("content")
    print(
        "%d|%s|%s|%s|%s|%s"
        % (
            seq,
            row.get("method", ""),
            row.get("path", ""),
            str(body.get("enginePaused")),
            len(content) if isinstance(content, str) else "-",
            row.get("auth_ok"),
        )
    )
