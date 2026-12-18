"""Bounded native metadata labels; never derive names from conversation text."""

from pathlib import PurePosixPath, PureWindowsPath
from importlib.resources import files
import json
import re
import unicodedata

from .harnesses import HARNESS_NAMES


_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")
_URL = re.compile(r"\b[a-z][a-z0-9+.-]*://", re.IGNORECASE | re.ASCII)
_PATH = re.compile(r'''(?:^|[\s"'=(])(?:/\S|~[/\\]|[A-Za-z]:[/\\]|\\\\)''')
_ASCII_WORD = re.compile(r"[A-Za-z0-9_]")
_ASCII_ALNUM = re.compile(r"[A-Za-z0-9]")
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
_CREDENTIAL_NAMES = frozenset(
    f"{head}{separator}{tail}"
    for head, tail in (("api", "key"), ("access", "token"), ("auth", "token"),
                       ("id", "token"), ("refresh", "token"), ("client", "secret"))
    for separator in ("", "_", "-")
) | frozenset(("x-amz-signature", "x-amz-security-token", "x-goog-signature",
               "token", "secret", "password", "passwd", "signature", "sig"))


def _formats():
    # The release generator writes this byte-for-byte beside the canonical Serve asset.
    data = json.loads(files(__package__).joinpath("secret_shapes.json").read_text())
    if data.get("version") != 1 or not isinstance(data.get("formats"), list):
        raise RuntimeError("unsupported secret shape asset")
    return tuple((row, re.compile(row["tail"], re.ASCII) if row["scan"] == "credential" else None)
                 for row in data["formats"])


_FORMATS = _formats()


def _legacy_secret(value, row):
    # Only ASCII case folds are relevant to the prefixes, and preserve offsets into value.
    text = value.translate(_ASCII_LOWER)
    for raw in row["prefixes"]:
        for spelling in ([raw, raw[:-1] + "_"] if row["id"] == "sk-key" else [raw]):
            prefix = spelling.lower(); at = text.find(prefix)
            while at >= 0:
                before = value[at - 1] if at else None
                after = at + len(spelling)
                if row["id"] == "sk-key" and (before is None or not _ASCII_WORD.match(before)):
                    return True
                if row["id"] == "github-token" and raw == row["prefixes"][0]:
                    return True
                if row["id"] == "slack-token" and raw.startswith("xox") and raw[3] in "baprs":
                    return True
                if row["id"] == "bearer-token" and (before is None or not _ASCII_WORD.match(before)) and value[after:after + 1].isspace():
                    return True
                if row["id"] == "aws-access-key" and raw == row["prefixes"][0] and re.match(r"[A-Z0-9]{12}", value[after:], re.IGNORECASE | re.ASCII):
                    return True
                at = text.find(prefix, at + 1)
    return False


_RUN = {"alnum": r"[A-Za-z0-9]", "word": r"[A-Za-z0-9_]", "part": r"[A-Za-z0-9_-]", "alnum-dash": r"[A-Za-z0-9-]"}
_FIXED = {"upper-digit": r"[A-Z0-9]", "part": r"[A-Za-z0-9_-]"}


def _format_secret(value, row, tail):
    flags = re.IGNORECASE | re.ASCII if row.get("ci") else re.ASCII
    for prefix in row["prefixes"]:
        for match in re.finditer(re.escape(prefix), value, flags):
            at = match.start(); after = match.end(); scan = row["scan"]
            if scan == "run" and (not row.get("nonAlnumStart") or at == 0 or not _ASCII_ALNUM.match(value[at - 1])):
                if re.match(_RUN[row["chars"]] + "{" + str(row["min"]) + ",}", value[after:], re.ASCII):
                    return True
            elif scan == "fixed" and re.match(_FIXED[row["chars"]] + "{" + str(row["count"]) + "}", value[after:], re.ASCII):
                return True
            elif scan == "credential":
                previous_is_alnum = at > 0 and _ASCII_ALNUM.match(value[at - 1])
                escaped_boundary = at >= 2 and value[at - 2] == "\\" and value[at - 1] in "nrt"
                if not previous_is_alnum or escaped_boundary:
                    body = value[after:after + row["look"]]
                    if tail.match(body): return True
            elif scan == "named":
                if row["id"] == "private-key-block" and re.match(r"(?=.{0,140}-----)(?: [A-Z0-9]+)* PRIVATE KEY(?: [A-Z0-9]+)*-----", value[after:], re.ASCII): return True
                if row["id"] == "agentrun-api-key":
                    body = re.match(r"[A-Za-z0-9_-]{43,}", value[after:], re.ASCII)
                    if body and re.search(r"[A-Z0-9]", body.group()): return True
                if row["id"] == "jwt" and re.match(r"[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", value[after:], re.ASCII): return True
                if row["id"] == "webhook-secret" and re.match(r"[A-Za-z0-9+/]{24,}={0,2}", value[after:], re.ASCII): return True
                if row["id"] == "url-credential":
                    parameter = re.match(r"([A-Za-z_-]{1,21})=([^\s&#\"'`<>\\\[\]]{16,})", value[after:], re.ASCII)
                    if parameter and parameter.group(1).lower() in _CREDENTIAL_NAMES: return True
    return False


def _secret(value):
    return any(row["scan"] != "release" and (_legacy_secret(value, row) or _format_secret(value, row, tail))
               for row, tail in _FORMATS)


def label(value, *, project=False):
    """Return safe metadata, truncated without splitting a UTF-16 surrogate pair."""
    if not isinstance(value, str):
        return None
    value = value.strip()
    if (not value or _CONTROL.search(value) or
            any(unicodedata.category(char) in {"Cf", "Cs"} for char in value) or
            _secret(value) or _URL.search(value) or "\\" in value or
            ("/" in value if project else _PATH.search(value))):
        return None
    limit = 80 if project else 120
    units = 0
    for index, char in enumerate(value):
        units += 2 if ord(char) > 0xffff else 1
        if units > limit:
            return value[:index].rstrip() or None
    return value


def native_labels(row, harness, identity, cwd):
    # cwd and task paths are local inputs only; only their last component may leave.
    path = PureWindowsPath(cwd) if "\\" in cwd else PurePosixPath(cwd)
    project = label(path.name, project=True)
    name = label(row.get("name")) or label(row.get("title"))
    nickname = label(row.get("agentNickname"))
    if not name:
        source = row.get("source")
        subagent = source.get("subAgent") if isinstance(source, dict) else None
        spawn = subagent.get("thread_spawn") if isinstance(subagent, dict) else None
        task_path = spawn.get("agent_path") if isinstance(spawn, dict) else None
        if isinstance(task_path, str):
            task = label(PurePosixPath(task_path).name)
            if task:
                task = task.replace("_", " ").replace("-", " ")
                task = task[0].upper() + task[1:]
                name = label(task + (" · " + nickname if nickname else ""))
        if not name and nickname:
            role = label(row.get("agentRole"))
            name = label(nickname + (" · " + role if role else ""))
    if not name:
        name = " · ".join(part for part in (
            HARNESS_NAMES.get(harness, harness.title()), project, identity[-8:]) if part)
    return name, project
