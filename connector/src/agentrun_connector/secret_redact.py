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

# A private key's body with no BEGIN line before it: a command's last lines, a file read from its middle, a key kept as
# one line. Between two of its lines stand a line break (escaped in a JSON string, at any depth), what a string literal
# puts around it, and the next line's lead: a path and a number, a line number, a diff's or a quote's sign, or a log's own
# words, which end in a number, a sign or a time with a blank after it. A plain word alone after those is the log's.
_KEY_CHAR = r"(?:[A-Za-z0-9+]|\\{0,8}/)"
_KEY_RUN = _KEY_CHAR + r"{%s,16384}={0,2}"
_KEY_BREAK = r"(?:\r?\n|\r|\\{1,8}r\\{1,8}n|\\{1,8}[nr])"
_KEY_LINE_END = r"(?=[ \t]*(?:[\r\n\"'`<]|\\{1,8}[nr\"']|\Z))"
_KEY_LEAD = r"(?:(?:[^\s:\\]{1,100}[:-]\d{1,7}[:-])?(?:(?!-----)[\s\d:>|\u2192+\"'`-]|\\{1,8}(?:t|u2192)){0,24}|[^\r\n\\\"'`]{0,99}(?:[^\sA-Za-z\\\"'`]|\dZ)[ \t]{1,8}(?!(?:[A-Z]?[a-z]{1,39}|[A-Z]{1,39})" + _KEY_LINE_END + "))"
_KEY_NEXT = r"(?:\\{1,8}n)?[\"'`,+ \t]{0,8}" + _KEY_BREAK + _KEY_LEAD
# The key's own first bytes: an OpenSSH key's name, or the version and the algorithm of an RSA, EC, Ed25519 or X25519 key.
_KEY_START = re.compile(
    r"(?:b3BlbnNzaC1rZXktdjE|MC4CAQAwBQYDK2V|MHcCAQEEI|MIGkAgEBBD|MIHcAgEBBE|MI[GH][A-Za-z0-9+/]AgEAMB[AM]GByqGSM49AgEG|"
    r"MI[A-Za-z0-9+/]{4}(?:IBADANBgkqhkiG9w0BAQEFAASC|IBAAKC(?:A[QYg]|BA)EA|IBAAKBgQ))"
    + _KEY_CHAR + "{8,16384}={0,2}"
    # A run shorter than 40 may be a word: it is a line of the key where the line ends after it.
    + "(?:" + _KEY_NEXT + "(?:" + _KEY_RUN % 40 + "|" + _KEY_RUN % 16 + _KEY_LINE_END + "))*"
    # A shorter last line: whole groups of four, alone on its line.
    + "(?:" + _KEY_NEXT + "(?:" + _KEY_CHAR + "{4}){0,3}" + _KEY_CHAR + r"{2}(?:==|" + _KEY_CHAR + "(?:=|" + _KEY_CHAR + "))" + _KEY_LINE_END + ")?"
)
# Its lines above its END line. They are found from that line up, on the text read backwards: a search forward would
# start again at every line of a long base64 text.
_KEY_BACK_CHAR = r"(?:/\\{0,8}|(?!(?:[nrt]|2912u)\\)[A-Za-z0-9+])"
_KEY_BACK_BREAK = r"(?:\n\r?|\r|n\\{1,8}r\\{1,8}|[nr]\\{1,8})"
_KEY_BACK_LEAD = r"(?:(?:[\s\d:>|\u2192+\"'`-]|(?:t|2912u)\\{1,8}){0,24}(?:[:-]\d{1,7}[:-][^\s:\\]{1,100})?|[ \t]{1,8}(?:[^\sA-Za-z\\\"'`]|Z\d)[^\r\n\\\"'`]{0,99})"
# A "+" that ends a string literal's line stands after a quote or a blank; after base64 it is the line's own.
_KEY_BACK_NEXT = _KEY_BACK_LEAD + _KEY_BACK_BREAK + r"(?:[\"'`, \t]|\+(?![A-Za-z0-9+/])){0,8}(?:n\\{1,8})?"
# As above: a run shorter than 40 is a line where only a lead stands before it on its line, or in its string.
_KEY_BACK_RUN = (
    "={0,2}(?:" + _KEY_BACK_CHAR + "{40,16384}|" + _KEY_BACK_CHAR + "{%s,39}(?=" + _KEY_BACK_LEAD + "(?:" + _KEY_BACK_BREAK + r"|[\"'`]|\Z)))"
)
_KEY_TAIL = re.compile(
    r"-----YEK ETAVIRP (?:[A-Z0-9]+ )*DNE-----" + _KEY_BACK_NEXT
    + "(" + _KEY_BACK_RUN % 1 + "(?:" + _KEY_BACK_NEXT + _KEY_BACK_RUN % 16 + ")*"
    # The uppermost line, cut short by the text's own beginning.
    + "(?:" + _KEY_BACK_NEXT + _KEY_BACK_CHAR + r"{1,15}(?=[\"'`]|\Z))?)"
)


def _cut_key_lines(text):
    """``text`` with a private key's lines cut where no BEGIN line stands before them. Its END line stays."""
    text = _KEY_START.sub(REDACTED, text)
    if "-----END" not in text:
        return text
    back = text[::-1]
    for match in reversed([found for found in _KEY_TAIL.finditer(back) if len(found[1]) >= 16]):
        back = back[: match.start(1)] + REDACTED[::-1] + back[match.end(1) :]
    return back[::-1]


def _cut(match):
    """What a secret's match shows: ``[redacted]``, after the colour code read with it."""
    return (match.groupdict().get("colour") or "") + REDACTED


def redact_shapes(text):
    """``text`` with every secret the shipped shapes match replaced by ``[redacted]``."""
    for pattern, replacement in _KEEP.values():
        text = pattern.sub(replacement, text)
    for pattern in _PATTERNS:
        text = pattern.sub(_cut, text)
    return _cut_key_lines(text)
