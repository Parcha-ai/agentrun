"""Redact every secret shape the connector ships (secret_shapes.json) out of text it uploads.

session_labels reads the same asset to decide whether a label holds a secret; this reads it to cut the secret out of
longer text (instruction files, skill files, tool output), so the two never disagree on what a secret looks like. Each
row of the asset becomes one pattern, and a row this module has no pattern for fails the import, so a shape added to
the asset is never silently skipped.
"""

from importlib.resources import files
import json
import re

REDACTED = "[redacted]"

_FIXED = {"upper-digit": "[A-Z0-9]", "part": "[A-Za-z0-9_-]"}
_RUN = {"alnum": "[A-Za-z0-9]", "word": "[A-Za-z0-9_]", "part": "[A-Za-z0-9_-]", "alnum-dash": "[A-Za-z0-9-]"}
# A secret starts where no letter or digit precedes it, or right after a JSON escape, as a tool argument serialized with
# json.dumps holds it ("\\nhf_...", "\\u2028hf_...").
_AFTER_ESCAPE = r"(?<=\\[bfnrt])|(?<=\\u[0-9A-Fa-f]{4})"
# Or right after a terminal's colour code ("ESC[1;32m", the "ESC[K" of grep), its ESC as it is or as json.dumps writes
# it. A look back has a fixed length, so the code is read with the secret, and _cut puts it back.
_COLOUR = r"(?P<colour>(?:\x1b|\\u001[bB])\[[0-9;]{0,40}[mK])"
_NOT_ALNUM_BEFORE = rf"(?:(?<![A-Za-z0-9])|{_AFTER_ESCAPE}|{_COLOUR})"
_NOT_WORD_BEFORE = rf"(?:(?<![A-Za-z0-9_])|{_AFTER_ESCAPE}|{_COLOUR})"
_WORD_EDGE = rf"(?:\b|{_AFTER_ESCAPE}|{_COLOUR})"
_CREDENTIAL_NAMES = (
    "api[_-]?key|access[_-]?token|auth[_-]?token|id[_-]?token|refresh[_-]?token|client[_-]?secret|"
    "x-amz-signature|x-amz-security-token|x-goog-signature|token|secret|password|passwd|signature|sig"
)
# A row whose secret is part of a longer match: the pattern's groups keep what is not secret.
_KEEP = {
    # The password runs to the last "@" before the host: a password may itself hold "@" or "/" unencoded. A port and a
    # path ("localhost:3000/@scope/pkg") are a host, not a user and password.
    "url-password": (
        re.compile(
            # Bounded repeats: an unbounded scheme, user or password part scans the rest of the text from every letter
            # or "://", which is quadratic on a long reply with no space in it. A scheme is at most 32 characters.
            _WORD_EDGE + r"""(?P<kept>[A-Za-z][A-Za-z0-9+.-]{0,31}://[^\s"'`<>/:@]{0,256}:)(?!\d{1,5}/)(?:[^\s"'`<>@]{0,512}@){1,16}(?=[A-Za-z0-9\[])"""
        ),
        r"\g<colour>\g<kept>" + REDACTED + "@",
    ),
    "url-credential": (
        re.compile(r"""([?&](?:""" + _CREDENTIAL_NAMES + r""")=)[^\s&#"'`<>\\\[\]]{16,}""", re.IGNORECASE),
        r"\1" + REDACTED,
    ),
}
_NAMED = {
    "private-key-block": r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)",
    "agentrun-api-key": r"ar_key_[A-Za-z0-9_-]{43,}",
    "jwt": r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}",
    "webhook-secret": r"whsec_[A-Za-z0-9+/]{24,}={0,2}",
    "bearer-token": _NOT_WORD_BEFORE + r"bearer\s+(?:[^\s\\\"',;}]|\\+(?:/|u00(?:2[bf]|3d)))+",
}


def _pattern(row):
    """The redaction pattern for one row of the asset, or None for a row whose secret is cut by ``_KEEP``."""
    scan, ident = row["scan"], row["id"]
    flags = re.IGNORECASE if row.get("ci") else 0
    prefixes = "|".join(re.escape(prefix) for prefix in row.get("prefixes", ()))
    if ident in _KEEP:
        return None
    if scan == "release":
        return re.compile(re.sub(r"^\\b", lambda _: _WORD_EDGE, row["pattern"]), re.IGNORECASE if "i" in row.get("flags", "") else 0)
    if scan == "fixed":
        return re.compile(f"(?:{prefixes}){_FIXED[row['chars']]}{{{row['count']}}}", flags)
    if scan == "run":
        lead = _NOT_ALNUM_BEFORE if row.get("nonAlnumStart") else ""
        return re.compile(f"{lead}(?:{prefixes}){_RUN[row['chars']]}{{{row['min']},}}", flags)
    if scan == "credential":
        return re.compile(f"{_NOT_ALNUM_BEFORE}(?:{prefixes}){row['tail'].removeprefix('^')}", flags)
    if scan == "named" and ident in _NAMED:
        return re.compile(_NAMED[ident], re.IGNORECASE if ident == "bearer-token" else flags)
    raise RuntimeError(f"no redaction pattern for the secret shape {ident!r} ({scan})")


def _patterns():
    data = json.loads(files(__package__).joinpath("secret_shapes.json").read_text())
    if data.get("version") != 1 or not isinstance(data.get("formats"), list):
        raise RuntimeError("unsupported secret shape asset")
    return tuple(pattern for row in data["formats"] if (pattern := _pattern(row)) is not None)


_PATTERNS = _patterns()


def _cut(match):
    """What a secret's match shows: ``[redacted]``, after the colour code read with it."""
    return (match.groupdict().get("colour") or "") + REDACTED


def redact_shapes(text):
    """``text`` with every secret the shipped shapes match replaced by ``[redacted]``."""
    for pattern, replacement in _KEEP.values():
        text = pattern.sub(replacement, text)
    for pattern in _PATTERNS:
        text = pattern.sub(_cut, text)
    return text
