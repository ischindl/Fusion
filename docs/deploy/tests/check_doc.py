"""Allowed-character gate for the Slovak prose this card writes into tracked files.

`scripts/check-nonlatin-tracked-text.mjs` refuses letters outside Latin/Common, but it does not notice a
wrong *Latin* letter: the first draft of the RUFU-1187 doc section carried three U+00C5 letters and a CJK pair inside
middle of Slovak sentences, and only the CJK pair would have failed the gate. This scanner is stricter on
the Latin side: anything that is not ASCII, not a letter of the Slovak alphabet, and not one of the
typographic marks this document already uses, is reported with its line and code point.
"""
import io
import sys

ALLOWED_EXTRA = set(
    "\u00e1\u00e4\u010d\u010f\u00e9\u00ed\u013a\u013e\u0148\u00f3\u00f4\u0155\u0161\u0165\u00fa\u00fd\u017e"
    "\u00c1\u00c4\u010c\u010e\u00c9\u00cd\u0139\u013d\u0147\u00d3\u00d4\u0154\u0160\u0164\u00da\u00dd\u017d"
    "\u201e\u201c\u201d\u2018\u2019\u2013\u2014\u2192\u2026\u00a0\u00b7"
)

# Latin letters that are not Slovak: a wrong one of these is how a model-authored Slovak sentence leaks.
SUSPECT_LATIN = set("\xe2\xea\u0169\u014b\u00ef\u00fc\xf5\u00f0\u00fe\u017f\u0219\u021b\u02DD")


def scan(path):
    text = io.open(path, encoding="utf-8").read()
    findings = []
    for lineno, line in enumerate(text.split("\n"), 1):
        for col, ch in enumerate(line):
            o = ord(ch)
            if o < 128 or ch in ALLOWED_EXTRA:
                continue
            kind = "suspect-latin" if ch in SUSPECT_LATIN else "out-of-alphabet"
            findings.append((lineno, col, hex(o), kind, line.strip()[:96]))
    return findings


bad = 0
for p in sys.argv[1:]:
    for f in scan(p):
        bad += 1
        print("%s:%d:%d %s %s  |%s|" % (p.rsplit("/", 1)[-1], f[0], f[1], f[2], f[3], f[4]))
print("findings: %d" % bad)
sys.exit(1 if bad else 0)
