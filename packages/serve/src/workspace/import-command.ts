// Each side mounts its agent folder and, where separate, its record folder.
// The destination mount is held exclusively for the entire check, copy and read-back.
import { deflateSync } from "node:zlib";
import { ARCHIL_TOOL_UID } from "@parcha/agentrun-computer";
import { quote } from "./archil-exec.js";

// The mounted copy and the file API preview select the same names.
export const importNames = {
  logins: ["home/.codex/auth.json", "home/.claude/.credentials.json", "home/.claude.json", "home/.config/cursor/auth.json"],
  privateFolder: "home/.model-logins",
  agent: ["home", "workspace", "runs", "home.sync.json", "workspace.sync.json"],
  run: ["work", "sync.json"],
};
const quoted = (names: string[]) => names.map(name => JSON.stringify(name)).join(", ");

// Omitted means beside the tree, false means separate and absent.
type Records = { source?: boolean; target?: boolean };

export function importCommand(input: object, records: Records = {}): string {
  const encoded = deflateSync(JSON.stringify(input)).toString("base64");
  return `env -i PATH=/usr/local/bin:/usr/bin:/bin python3 -I -c ${quote(program(records, "compare" in input && input.compare === true))} ${ARCHIL_TOOL_UID} ${encoded} 2>/dev/null`;
}

// Select roots here so every layout uses the same validation, fingerprints, rename and read-back.
function program({ source, target }: Records, compare: boolean) {
  const src = source === undefined ? "src" : "record_src";
  const read = source === undefined ? "src" : "(record_src if path == sync else src)";
  const write = target === undefined ? "dst" : "(record_dst if path == sync else dst)";
  const missingTarget = target ? " and path != sync" : target === false ? " or path == sync" : "";
  const roots = [
    ...(source === undefined ? [] : [`record_src = ${source ? '"/mnt/archil/record_source"' : "None"}`]),
    ...(target === undefined ? [] : [`record_dst = ${target ? '"/mnt/archil/record_target"' : "None"}`]),
    ...(source ? ["mounts.append(record_src)"] : []),
    ...(target ? ["mounts.append(record_dst)"] : []),
  ];
  return String.raw`
import base64, bisect, collections, hashlib, json, os, shutil, signal, stat, subprocess, sys, time, zlib

src, dst = "/mnt/archil/source", "/mnt/archil/target"
uid = int(sys.argv[1])
args = json.loads(zlib.decompress(base64.b64decode(sys.argv[2])))
part, cursor, sync = args["part"], args["cursor"], args["sync"]
apply = "allow" in args
preview = args["dry"] and not apply
clean = bool(args.get("clean"))
write = apply and not args["dry"]
assert not (write and args["sourceOnly"])
def decode(path):
    return os.fsdecode(bytes.fromhex(path[6:])) if path.startswith("bytes:") else path

def encode(path):
    try:
        path.encode("utf8")
        return path
    except UnicodeEncodeError:
        return "bytes:" + os.fsencode(path).hex()

after = decode(cursor).split("/") if cursor else []
left = collections.Counter()
cleanup = set(args.get("cleanup", []))
packed = args.get("hidden", "")
hidden = {packed[i:i+16] for i in range(0, len(packed), 16)}

def staged_name(path):
    return path in cleanup or (hidden and hashlib.sha256(os.fsencode(path)).hexdigest()[:16] in hidden)

counts = {k: dict(count=0, bytes=0) for k in ("file", "link", "folder")}
start = time.monotonic()
seconds = min(args["budget"] / 1000, args["until"] / 1000 - time.time())
deadline = start + (seconds if apply else min(35, seconds / 2)) - 1

def expire(signum, frame):
    raise TimeoutError()

signal.signal(signal.SIGALRM, expire)

def remaining(end=None):
    seconds = (deadline if end is None else end) - time.monotonic()
    if seconds <= 0:
        raise TimeoutError()
    return seconds

def answer(**fields):
    print(json.dumps(dict(fields, marker=args["marker"]), ensure_ascii=True))
    sys.exit(0)

def info(path):
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None

def kind(s):
    for test, name in [(stat.S_ISDIR, "folder"), (stat.S_ISREG, "file"),
                       (stat.S_ISLNK, "link"), (stat.S_ISFIFO, "pipe"), (stat.S_ISSOCK, "socket")]:
        if test(s.st_mode):
            return name
    return "device"

mounts = [src] if args["sourceOnly"] else [dst] if clean else [src, dst]${roots.length ? "\n" + roots.join("\n") : ""}
if os.geteuid() not in (0, uid) or any(not info(root) or kind(info(root)) != "folder" for root in mounts):
    sys.exit(1)

# Set the mode in mkdir itself. A cut before chown or the final pass must
# never leave a private folder with the default permissions.
def make_folder(full, mode):
    mask = os.umask(0)
    try:
        os.mkdir(full, mode)
    finally:
        os.umask(mask)
    os.chown(full, uid, uid, follow_symlinks=False)

def make_source_folder(path, s):
    mode = stat.S_IMODE(s.st_mode) & 0o1777
    # Without root, keep our own new folder writable for its children.
    # Only this page may restore the requested mode.
    writable = mode | 0o700 if os.geteuid() != 0 and not (mode & stat.S_IWUSR) else mode
    make_folder(dst + "/" + path, writable)
    if writable != mode:
        temporary_modes[path] = writable
    folders[path] = s

# No lookup below a non-directory, including the fixed components of a run part.
def parents(root, path, create=False):
    parts = path.split("/")
    for depth, name in enumerate(parts[:-1]):
        root += "/" + name
        s = info(root)
        if s is None:
            if not create:
                return True
            if depth < part.count("/"):
                os.mkdir(root, 0o755)
                os.chown(root, uid, uid)
                continue
            parent = "/".join(parts[:depth + 1])
            if parent in refused:
                # Keep the private fallback for an entry refused on this page.
                make_folder(root, 0o700)
                continue
            # A continuation skips every ancestor of its cursor.
            source = info(src + "/" + parent)
            if not source or kind(source) != "folder":
                return False
            make_source_folder(parent, source)
        elif kind(s) != "folder":
            return False
    return True

if args.get("probe"):
    answer(roots=[root for root in ("home", "workspace")
                  if info(src + "/" + root) or ${source === undefined ? "" : "record_src and "}info(${src} + "/" + root + ".sync.json")])

if args.get("inferred"):
    # A run sibling alone is no evidence of a saved work tree.
    if not parents(src, part):
        answer(missing=True)
    if ${source === undefined ? "" : "not record_src or not parents(record_src, sync) or "}not info(${src} + "/" + sync):
        tree = info(src + "/" + part)
        if not tree:
            answer(missing=True)
        if kind(tree) == "folder":
            with os.scandir(src + "/" + part) as entries:
                if next(entries, None) is None:
                    answer(missing=True)

def names(path):
    s = info(path)
    return sorted(os.listdir(path)) if s and kind(s) == "folder" else []

logins = {${quoted(importNames.logins.slice(0, 2))},
          ${quoted(importNames.logins.slice(2))}}

def walk(root, path, source_side):
    parts = path.split("/")
    ancestor = parts == after[:len(parts)]
    if not ancestor and parts < after:
        return
    if encode(path) != path:
        if parts > after:
            yield path, "invalid"
        return
${compare ? `    if not source_side and (path in logins or path == "${importNames.privateFolder}"):
        return
` : ""}    if source_side and (path in logins or path == "${importNames.privateFolder}"):
        if parts > after:
            yield path, "sign_in" if path in logins else ".model-logins"
        return
    full = root + "/" + path
    try:
        s = info(full)
        if not s:
            return
        children = names(full) if kind(s) == "folder" else []
    except OSError:
        if parts > after:
            yield path, "invalid"
        return
    if parts > after:
        yield path, kind(s) if source_side and kind(s) not in counts else s
    # Only the ancestors of the cursor need a lookup among earlier names.
    first = bisect.bisect_left(children, after[len(parts)]) if ancestor and len(parts) < len(after) else 0
    for name in children[first:]:
        child = path + "/" + name
        if source_side or not staged_name(child):
            yield from walk(root, child, source_side)

# Merge in component order. A path occupies one position whether missing or installed.
def inventory():
    source = walk(src, part, True) if parents(src, part) else iter(())
    target = walk(dst, part, False) if not args["sourceOnly"] and parents(dst, part) else iter(())
    a, b = next(source, None), next(target, None)
    while a or b:
        if not a or (b and b[0].split("/") < a[0].split("/")):
            yield b[0], None, True
            b = next(target, None)
        else:
            both = b and a[0] == b[0]
            yield a[0], a[1], both
            if both:
                b = next(target, None)
            a = next(source, None)

    # The sidecar is last, outside the tree. A continuation always names a path in the tree.
${compare ? `    other = ${target === undefined ? "dst" : "record_dst"}
    if other and parents(other, sync) and info(other + "/" + sync) and not (${src} and parents(${src}, sync) and info(${src} + "/" + sync)):
        yield sync, "invalid", False
` : ""}    if ${source === undefined ? "" : "record_src and "}parents(${src}, sync):
        try:
            s = info(${src} + "/" + sync)
            if s:
                yield sync, s if kind(s) == "file" else "invalid", False
        except OSError:
            yield sync, "invalid", False

def fingerprint(full, s, source=False, body=None):
    if not s:
        return None
    k = kind(s)
    # A folder can inherit setgid from its destination parent.
    mode = stat.S_IMODE(s.st_mode) & (0o1777 if source or k == "folder" else 0o7777)
    h = hashlib.sha256()
    if k == "link":
        h.update(os.fsencode(os.readlink(full)))
    if body is not None:
        h.update(body)
        return [k, mode, len(body), h.hexdigest()]
    if k == "file":
        with os.fdopen(os.open(full, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                h.update(chunk)
    size = s.st_size if k in ("file", "link") else 0
    return [k, mode, size, h.hexdigest()]

def target(path):
    if args["sourceOnly"]${missingTarget}:
        return None
    if not parents(${write}, path):
        return ["blocked", 0, 0, ""]
    full = ${write} + "/" + path
    s = info(full)
    if path == sync and s and (kind(s) != "file" or s.st_size > args["syncMax"]):
        return ["blocked", 0, 0, ""]
    return fingerprint(full, s)

def identity(f):
    return "%s:%o:%s" % (f[0], f[1], f[3]) if f else None

def metadata(path, s, set_mode=True):
    os.chown(path, uid, uid, follow_symlinks=False)
    if set_mode and not stat.S_ISLNK(s.st_mode):
        os.chmod(path, stat.S_IMODE(s.st_mode) & 0o1777)
    os.utime(path, ns=(s.st_atime_ns, s.st_mtime_ns), follow_symlinks=False)

# Validate names against every recorded link, independent of entry order.
def valid_name(name, links):
    if "\x00" in name or "\\" in name:
        return False
    try:
        name.encode("utf8")
    except UnicodeEncodeError:
        return False
    parts = name.split("/")
    return (all(segment not in ("", ".", "..") for segment in parts)
            and not any("/".join(parts[:i]) in links for i in range(1, len(parts))))

def invalid_json(value):
    raise ValueError()

def sync_body(s, report=False):
    maximum = args["syncMax"]
    if not s or kind(s) != "file" or s.st_size > maximum:
        raise ValueError()
    with os.fdopen(os.open(${src} + "/" + sync, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
        raw = stream.read(maximum + 1)
    if len(raw) > maximum:
        raise ValueError()
    data = json.loads(raw.decode("utf8"), parse_constant=invalid_json)
    if not isinstance(data, dict):
        raise ValueError()
    links = data.get("links", {})
    if not isinstance(links, dict):
        raise ValueError()
    clean = {}
    changed = False
    for field in ("modes", "links"):
        values = data.get(field, {})
        if not isinstance(values, dict):
            raise ValueError()
        kept = {}
        for name, value in values.items():
            path = part + "/" + name
            if path in logins or path == "${importNames.privateFolder}" or path.startswith("${importNames.privateFolder}/"):
                changed = True
                continue
            valid = valid_name(name, links)
            if field == "links":
                valid = valid and isinstance(value, str) and "\x00" not in value
            else:
                valid = valid and type(value) == int and 0 <= value <= 0o7777
            if not valid:
                if report:
                    refuse(path)
                changed = True
                continue
            if field == "modes" and value & 0o6000:
                value &= 0o1777
                changed = True
            kept[name] = value
        clean[field] = kept
    if not changed:
        return raw
    body = json.dumps(clean, ensure_ascii=False, separators=(",", ":")).encode("utf8")
    if len(body) > maximum:
        raise ValueError()
    return body

SMALL_FILE = 8 * 1024 * 1024

def small_file(s):
    return stat.S_ISREG(s.st_mode) and s.st_size <= SMALL_FILE

def install(path, s, wanted, temporary, body):
    if not parents(${write}, path, True):
        return False
    source, final = ${read} + "/" + path, ${write} + "/" + path
    tmp = os.path.dirname(final) + "/" + temporary
    if info(tmp):
        return False
    try:
        if body is not None:
            with open(tmp, "xb") as stream:
                stream.write(body)
        elif stat.S_ISLNK(s.st_mode):
            os.symlink(os.readlink(source), tmp)
        elif small_file(s):
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
            with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW), "rb") as reader:
                with os.fdopen(os.open(tmp, flags, 0o600), "wb") as writer:
                    shutil.copyfileobj(reader, writer, 1024 * 1024)
        else:
            subprocess.run(["cp", "-a", "--no-preserve=ownership,mode,xattr", "--", source, tmp],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=remaining())
        metadata(tmp, s)
        if fingerprint(tmp, info(tmp)) != wanted:
            return False
        if path == sync and identity(target(path)) != args["allow"][path][1]:
            return False
        os.replace(tmp, final)
        return True
    finally:
        if info(tmp):
            os.unlink(tmp)

if write and info(dst).st_uid == 0:
    os.chown(dst, uid, uid, follow_symlinks=False)
if write or clean:
    ${target ? `def staged():
        for path in cleanup:
            # A switch moves records only. Check their earlier staging names too.
            yield dst, path
            parts = path.split("/")
            if len(parts) == 1 or (len(parts) == 3 and parts[0] == "runs"):
                yield record_dst, path
    for root, path in staged():` : "for path in cleanup:"}
        if parents(${target ? "root" : "dst"}, path):
            tmp = ${target ? "root" : "dst"} + "/" + path
            s = info(tmp)
            if s and kind(s) in ("file", "link"):
                os.unlink(tmp)
if clean:
    answer(cleaned=True)

if not apply and not cursor:
    if not args.get("skipSummary"):
        for name in names(src):
            if name not in (${quoted(importNames.agent)}):
                left[encode(name)] += 1
        listed = set(args["runs"])
        for run in names(src + "/runs"):
            if hashlib.sha256(os.fsencode(run)).hexdigest()[:24] not in listed:
                left["unlisted"] += 1
    if part.startswith("runs/") and parents(src, part):
        for name in names(src + "/" + os.path.dirname(part)):
            if name not in (${quoted(importNames.run)}):
                left[encode(name)] += 1

# Estimate the deflated permit map, including a fresh staging name per
# change. The server knows which replacements are allowed and fits the
# actual command. Equal entries only take space in this reply.
summary = left.copy()
def plan():
    entries, last, more = [], cursor, False
    compressor = zlib.compressobj()
    used = len(compressor.compress(json.dumps([cursor, args["cleanup"], packed], ensure_ascii=False).encode()))
    reply_bytes = len(json.dumps(summary))
    for path, s, both in inventory():
        if last != cursor and (used >= 40000 or reply_bytes >= 3 * 1024 * 1024 or time.monotonic() >= deadline - 1):
            more = True
            break
        if s is None or isinstance(s, str) or kind(s) == "folder":
            last = encode(path)
            continue
        try:
            signal.setitimer(signal.ITIMER_REAL, remaining())
            wanted = identity(fingerprint(${read} + "/" + path, s, True, sync_body(s) if path == sync else None))
            old = identity(target(path))
        except TimeoutError:
            if last != cursor:
                more = True
                break
            wanted, old = None, "timeout"
        except (OSError, ValueError, RecursionError):
            wanted, old = None, "read"
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
        entry = [path, wanted, old]
        entries.append(entry)
        reply_bytes += len(json.dumps(entry)) + 2
        if wanted != old:
            permit = entry + [".import-" + os.urandom(16).hex()] if wanted else entry
            used += len(compressor.compress(json.dumps(permit, ensure_ascii=False).encode()))
        last = encode(path)
    answer(plan=entries, last=last, more=more, omitted=summary)

if not apply and not preview:
    plan()

class Replan(Exception):
    pass

refused, different, written, installed, folders = {}, {}, [], [], {}
temporary_modes = {}
programs, extra, not_read = 0, 0, 0
overlap = dict(count=0, same=True)
limit = decode(args["last"]).split("/") if args.get("last") else []
last, more = cursor, args.get("more", False)
stop = min(start + 25, deadline - 1) if preview else deadline - 2

def refuse(path, timed_out=False):
    message = json.dumps(path)
    if timed_out:
        message += " this file is too large to move in one call"
    refused[path] = message
    different[path] = True

# An installed file counts as written once it is read back. The caller keeps both identities of the others.
def copy(path, s):
${compare ? `    # Compare every available file, even when the destination has no entry.
    old = target(path)
` : `    global not_read
    if preview:
        old = target(path)
        if old is None and path != sync and small_file(s):
            different[path] = True
            not_read += 1
            return
`}    full = ${read} + "/" + path
    body = sync_body(s, True) if path == sync else None
    wanted = fingerprint(full, s, True, body)
    if not preview:
        old = target(path)
    if old and old[0] != "blocked" and path != sync:
        overlap["count"] += 1
        overlap["same"] &= old == wanted
    if preview:
${compare ? `        # A server-file move installs the sync record with mode 0600.
        if path == sync and old and old[0] == "file":
            old[1] = wanted[1]
        if old != wanted or (path == part and wanted[0] != "folder"):
            different[path] = True
        return
` : ""}        if old and old != wanted:
            # Replan from the original cursor. Only the server knows which
            # differences belong to this move.
            raise Replan()
        if not old:
            different[path] = True
        return
    if wanted[0] == "folder":
        if old and old[0] != "folder":
            refuse(path)
            return
        if old and old[1] != wanted[1]:
            different[path] = True
            return
        if write:
            if not old:
                if not parents(dst, path, True):
                    refuse(path)
                    return
                make_source_folder(path, s)
            else:
                folders[path] = s
            return
    elif identity(old) != identity(wanted):
        permit = args["allow"].get(path)
        if not permit or permit[:2] != [identity(wanted), identity(old)]:
            refuse(path)
            return
        if write:
            if not install(path, s, wanted, permit[2], body):
                refuse(path)
                return
            installed.append(path)
    current = info(full)
    if fingerprint(full, current, True, sync_body(current) if path == sync else None) != target(path):
        different[path] = True
    elif path in installed:
        written.append(path)

for path, s, both in inventory():
    if apply and args["last"] != sync and (path == sync or path.split("/") > limit):
        last = args["last"]
        break
    if last != cursor and time.monotonic() >= stop:
        more = True
        break
    previous, last = last, encode(path)
    if s == "invalid":
        refuse(path)
        continue
    if s is None or isinstance(s, str):
        if s:
            left[s] += 1
        if both:
            extra += 1
${compare ? `            if s is None:
                target(path)
` : ""}        continue
    k = kind(s)
    if apply and path in args["failed"]:
        refuse(path, args["failed"][path] == "timeout")
    else:
        before = overlap.copy()
        try:
            end = min(start + 25, deadline) if preview and previous != cursor else deadline
            signal.setitimer(signal.ITIMER_REAL, remaining(end))
            copy(path, s)
        except Replan:
            signal.setitimer(signal.ITIMER_REAL, 0)
            # The plan reads from the cursor again, with the time of a plan that starts now.
            seconds = args["until"] / 1000 - time.time()
            deadline = time.monotonic() + min(35, seconds / 2) - 1
            plan()
        except (TimeoutError, subprocess.TimeoutExpired):
            # A later file gets the full budget at the start of the next page.
            if previous != cursor:
                last, more, overlap = previous, True, before
                break
${compare ? `            # No complete comparison on this page. Report an unreadable command result.
            raise
` : "            refuse(path, True)\n"}        except (OSError, subprocess.CalledProcessError, ValueError, RecursionError):
            refuse(path)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
    if path == sync:
        continue
    counts[k]["count"] += 1
    counts[k]["bytes"] += s.st_size if k != "folder" else 0
    programs += int(k == "file" and bool(s.st_mode & 0o111))

else:
    if apply:
        last = args["last"]

# A later page can change a parent folder's time.
if write and cursor:
    for path in installed + list(folders):
        parent = os.path.dirname(path)
        if parent.startswith(part) and parent not in folders and parents(src, parent):
            s = info(src + "/" + parent)
            if s and kind(s) == "folder":
                folders[parent] = s

for path in sorted(folders, key=lambda p: p.count("/"), reverse=True):
    try:
        actual = target(path)
        if not actual or actual[0] != "folder":
            refuse(path)
            continue
        # A continuation also visits parents it did not create. Leave a
        # different mode, owner and timestamps alone, including after a cut.
        s = folders[path]
        restore = temporary_modes.get(path) == actual[1]
        if not restore and actual[1] != (stat.S_IMODE(s.st_mode) & 0o1777):
            different[path] = True
            continue
        metadata(dst + "/" + path, s, set_mode=restore)
        if fingerprint(src + "/" + path, info(src + "/" + path), True) != target(path):
            different[path] = True
    except OSError:
        refuse(path)

answer(counts=counts, programs=programs, left_out=left, same=not different,
       extra=extra, overlap=overlap, different=[json.dumps(p) for p in list(different)[:20]],
       written=written, unverified=[p for p in installed if p not in written], refused=dict(count=len(refused), paths=list(refused.values())[:20]),
       done=not more, next=last if more else None, **({"not_read": not_read} if not_read else {}))
`;
}
