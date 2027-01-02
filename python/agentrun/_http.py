"""The wire: one try of one request over http.client, every read and write of it under the try's deadline, plus what the client and its live
calls (_live.py) share: the request they hand to the client's `send`, backoff, the check of a path argument, and a
failure's code. http.client follows no redirect and reads no proxy from the environment, so the key goes to the base
URL's own origin and nowhere else; the client follows a redirect itself, only where it may."""

from __future__ import annotations

import errno
import http.client
import io
import json
import math
import re
import socket
import ssl
import threading
import time
from dataclasses import dataclass, field
from email.message import Message
from email.utils import parsedate_to_datetime
from typing import Any, Iterator, List, Mapping, Optional, Sequence, Tuple, Type, Union, cast
from urllib.parse import quote

from ._errors import AgentRunRefused, AgentRunUnreachable, AgentRunUsage

# A header value http.client sends as it is: no line break or other control character, nothing outside Latin-1.
BAD_HEADER = re.compile(r"[\x00-\x08\x0a-\x1f\x7f]|[^\x00-\xff]")
BACKOFF = 0.5
MAX_BACKOFF = 30.0
MAX_RETRY_AFTER = 60.0
"""Outside a restart, the longest Retry-After waited out, in seconds: past it a GET is not tried again,
and a stream's reconnect waits this long."""
# What encodeURIComponent leaves as it is.
URI_COMPONENT_SAFE = "-_.!~*'()"
CHUNK = 64 * 1024


class Secret(str):
    """A str no printed form shows: its repr and str are [hidden], and pickle refuses it. What it holds goes on the wire
    as it is (http.client encodes the str itself), and `reveal()` gives it back as a plain str."""

    def __repr__(self) -> str:
        return "[hidden]"

    def __str__(self) -> str:
        return "[hidden]"

    def __format__(self, spec: str) -> str:
        return "[hidden]"

    def reveal(self) -> str:
        return str.__str__(self)

    def __reduce__(self) -> Any:
        raise TypeError("a secret is not pickled")


NOT_JSON: Any = object()
"""What parse_json gives for text that is not JSON."""


def parse_json(data: Union[bytes, str]) -> Any:
    """`data` parsed as JSON, or NOT_JSON. A parse error is swallowed here and never re-raised: a JSONDecodeError holds
    the whole text in its `doc`, so no error of this client is ever chained to one, and the text stays in this frame,
    which is gone by the time any error is raised."""
    try:
        return json.loads(data.decode("utf-8") if isinstance(data, bytes) else data)
    except (ValueError, RecursionError):  # JSONDecodeError, UnicodeDecodeError, and a nesting past the parser's depth
        return NOT_JSON


class Late(Exception):
    """Raised by `send` once an exchange's deadline passed: never seen by a caller."""


@dataclass
class Exchange:
    """What the client's `send` takes: a request already checked, its path under the base URL."""

    method: str
    path: str
    route: str
    retryable: bool
    headers: Mapping[str, str] = field(default_factory=lambda: {})
    body: Optional[bytes] = None
    timeout: Optional[float] = None
    """How long one try may take, its answer read included, in seconds (default: the client's)."""
    deadline: Optional[float] = None
    """When the whole call must end (a wait's timeout), on time.monotonic(): past it, `send` raises Late."""
    secret: bool = False
    """The body carried a secret: a refusal keeps only its code."""
    secrets: Sequence[str] = ()
    """The secret body's values: cut from a refusal before its code is read, as the API key is."""
    streamed: bool = False
    """The success's body is left to the caller, unread (a stream, a download asked to stream); else it is read whole
    inside the exchange, so a body cut midway is tried again or refused as any dropped connection is."""
    idle: Optional[float] = None
    """For a streamed answer: how long one read may wait on the server, in seconds."""


def backoff(tries: int, floor: float = 0.0) -> float:
    """The wait before try `tries + 1`: doubling up to its cap, and never under the server's own (`floor`)."""
    return max(floor, min(MAX_BACKOFF, BACKOFF * 2 ** (tries - 1)))


def pause(seconds: float) -> None:
    if seconds > 0:
        time.sleep(seconds)


@dataclass
class RestartWindow:
    """One request or stream interruption. Match packages/client/src/restart-policy.ts, in seconds."""

    end: Optional[float] = None
    delay: float = 0.5

    def retry(self, error: AgentRunRefused, *, deadline: float = math.inf, floor: float = 0.0) -> bool:
        """Wait for an explicit restart, preserving its last 503 if the next try would be too late."""
        details = error.error.get("details") if error.error else None
        if error.status != 503 or not isinstance(details, dict) or cast(Mapping[str, object], details).get("reason") != "server_unavailable":
            return False
        now = time.monotonic()
        if self.end is None:
            self.end = now + 120
        wait = max(self.delay, error.retry_after or 0.0, floor)
        if now + wait > self.end:
            raise error
        pause(min(wait, deadline - now))
        now = time.monotonic()
        if now >= deadline:
            raise Late()
        if now > self.end:  # The process may have been suspended during the wait.
            raise error
        self.delay = min(5.0, self.delay * 2)
        return True


def retry_after_of(headers: Message) -> float:
    """Retry-After in seconds (seconds or an HTTP date), 0 when there is none."""
    value = (headers.get("retry-after") or "").strip()
    if not value:
        return 0.0
    if re.fullmatch(r"[0-9]+", value):
        return float(value)
    try:
        return max(0.0, parsedate_to_datetime(value).timestamp() - time.time())
    except (TypeError, ValueError, IndexError, OverflowError):
        return 0.0


def segment_of(value: object, name: str, multi_segment: bool) -> str:
    """A path argument checked and encoded: whole, or, for a file path, segment by segment. One that the server would
    read as another route (empty, `.`, `..`, plain or encoded, or an encoded slash in a file path) is refused."""
    if not isinstance(value, str) or value == "":
        raise AgentRunUsage(f"{name} must be a string that is not empty.")
    segments = value.split("/")
    if any(re.sub("%2e", ".", segment, flags=re.IGNORECASE) in (".", "..") for segment in segments):
        raise AgentRunUsage(f"{name} may not hold a . or .. path segment, plain or encoded.")
    try:
        if not multi_segment:
            return quote(value, safe=URI_COMPONENT_SAFE)
        if any(segment == "" or re.search("%2f", segment, re.IGNORECASE) for segment in segments):
            raise AgentRunUsage(f"{name} may not hold an empty segment or an encoded slash.")
        return "/".join(quote(segment, safe=URI_COMPONENT_SAFE) for segment in segments)
    except UnicodeEncodeError:
        raise AgentRunUsage(f"{name} is not text that can be sent: it holds a lone surrogate.") from None


# The causes of a connection that was never made: no server took it. Any other failure took a connection and dropped it.
NOT_CONNECTED = frozenset({"ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL"})
# The causes of a TLS handshake the client refused (a certificate it does not trust, a name it does not match).
UNTRUSTED = re.compile(r"CERT|TLS|SSL|UNABLE_TO_")
_EAI = {getattr(socket, name): name for name in dir(socket) if name.startswith("EAI_") and isinstance(getattr(socket, name), int)}


def cause_of(error: BaseException) -> str:
    """A failure's code, never its message: an OSError's message can quote what it failed on. A try that ran out of its
    time is a timeout, whether it was connecting, in its TLS handshake or reading."""
    if isinstance(error, ssl.SSLCertVerificationError):
        return "CERT_" + _code(getattr(error, "reason", None), "VERIFY_FAILED")
    if isinstance(error, ssl.SSLError):
        return "SSL_" + _code(getattr(error, "reason", None), "ERROR")
    if isinstance(error, socket.gaierror):
        name = _EAI.get(error.errno or 0, "EAI_FAIL")
        return "ENOTFOUND" if name in ("EAI_NONAME", "EAI_NODATA") else name
    if isinstance(error, (socket.timeout, TimeoutError)):
        return "timeout"
    number = error.errno if isinstance(error, OSError) else None
    if isinstance(number, int) and number in errno.errorcode:
        return errno.errorcode[number]
    name = type(error).__name__
    return name if re.fullmatch(r"\w+", name) else "unknown"


def _code(value: object, fallback: str) -> str:
    return value if isinstance(value, str) and re.fullmatch(r"[A-Z0-9_]+", value) else fallback


class _Clock:
    """The time a try may still take: an end, on time.monotonic(), that every read and write of its socket checks, and a
    cap on each one (a stream's idle timeout). A server that sends a byte now and then cannot stretch a try past it."""

    def __init__(self, end: float) -> None:
        self.end = end
        self.each: Optional[float] = None
        self.expired = False

    def left(self) -> float:
        left = self.end - time.monotonic()
        if left <= 0:
            self.expired = True
            raise socket.timeout("timed out")
        return left if self.each is None else min(left, self.each)


class _Reader(io.RawIOBase):
    """The socket's bytes as http.client reads them, each read under the try's clock."""

    def __init__(self, owner: _Socket) -> None:
        super().__init__()
        self._owner = owner

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        sock = self._owner.sock
        sock.settimeout(self._owner.clock.left())
        try:
            return sock.recv_into(buffer)
        except socket.timeout:
            if self._owner.clock.each is None:
                self._owner.clock.expired = True
            raise

    def close(self) -> None:
        if not self.closed:
            self._owner.release()
        super().close()


class _Socket:
    """A connected socket as http.client uses it (sendall, makefile, close), its every read and write under the try's
    clock. Closed once the connection and every reader of it are."""

    def __init__(self, sock: socket.socket, clock: _Clock) -> None:
        self.sock = sock
        self.clock = clock
        self._readers = 0
        self._closed = False

    def sendall(self, data: Any) -> None:
        self.sock.settimeout(self.clock.left())
        self.sock.sendall(data)

    def makefile(self, mode: str = "rb", *args: Any, **kwargs: Any) -> io.BufferedReader:
        self._readers += 1
        return io.BufferedReader(_Reader(self))

    def release(self) -> None:
        self._readers -= 1
        self._shut()

    def close(self) -> None:
        self._closed = True
        self._shut()

    def _shut(self) -> None:
        if self._closed and self._readers <= 0:
            self.sock.close()


class Response:
    """One answer, its head read: the status, the headers and, once read, the body. It holds its connection until it is
    read whole or closed."""

    def __init__(self, connection: http.client.HTTPConnection, answer: http.client.HTTPResponse, clock: _Clock) -> None:
        self._connection = connection
        self._answer = answer
        self._clock = clock
        self.status = answer.status
        self.headers: Message = answer.headers
        self.data: Optional[bytes] = None

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    @property
    def timed_out(self) -> bool:
        """The try's time ran out while this answer was read."""
        return self._clock.expired

    def read(self) -> bytes:
        """The body, read whole within the try's time: a body cut midway, or one that does not come in time, raises."""
        if self.data is None:
            try:
                self.data = b"" if self.status in (204, 205, 304) else self._answer.read()
            finally:
                self.close()
        return self.data

    def stream(self, timeout: Optional[float], base_url: Optional[str] = None) -> StreamedResponse:
        """The body left to the caller: the try's end is off, and each read waits at most `timeout`."""
        self._clock.end = math.inf
        self._clock.each = timeout
        return StreamedResponse(self._connection, self._answer, base_url)

    def close(self) -> None:
        self._answer.close()
        self._connection.close()

    def __repr__(self) -> str:
        return f"Response(status={self.status})"


class StreamedResponse:
    """A download's answer with its body unread, as `stream=True` gives it: read it, or iterate it in chunks, then close
    it (or use it as a context manager). Each read waits at most the call's timeout. A read that fails (the server stalls
    past that timeout, or the body is cut before its length) raises AgentRunUnreachable with the failure's code, and the
    connection is closed: nothing is tried again, since bytes already read are the caller's."""

    def __init__(self, connection: http.client.HTTPConnection, answer: http.client.HTTPResponse, base_url: Optional[str] = None) -> None:
        self._connection = connection
        self._answer = answer
        # The base URL a failed read names; None for the timeline's own stream, whose reader takes a failure as a drop.
        self._base_url = base_url
        self.status: int = answer.status
        self.headers: Message = answer.headers

    def _guarded(self, size: int, whole: bool) -> bytes:
        """One read of the body, by read (`whole`) or read1. Its failure is kept as a code and raised past the except, so
        nothing chains to it: an IncompleteRead holds the part of the body that came, which no error of this client
        carries."""
        if self._base_url is None:
            return (self._answer.read() if size < 0 else self._answer.read(size)) if whole else self._answer.read1(size)
        failed: Optional[str] = None
        data = b""
        try:
            data = (self._answer.read() if size < 0 else self._answer.read(size)) if whole else self._answer.read1(size)
            # A body with a length that ends early reads as its end: http.client says nothing of the bytes it lacks.
            if not data and size != 0 and self._answer.length:
                failed = "IncompleteRead"
        except Exception as error:  # noqa: BLE001 - every failure of a read is its outcome, as a code
            failed = cause_of(error)
        if failed is None:
            return data
        self.close()
        raise AgentRunUnreachable(self._base_url, failed)

    def read(self, size: int = -1) -> bytes:
        """Up to `size` bytes of the body, or the rest of it."""
        return self._guarded(size, True)

    def read1(self, size: int = CHUNK) -> bytes:
        """What the next read of the connection gives, at most `size` bytes; b"" at the end."""
        return self._guarded(size, False)

    def iter_bytes(self, chunk_size: int = CHUNK) -> Iterator[bytes]:
        """The body in chunks of at most `chunk_size` bytes, as they come."""
        while True:
            chunk = self.read1(chunk_size)
            if not chunk:
                return
            yield chunk

    def close(self) -> None:
        self._answer.close()
        self._connection.close()

    def __enter__(self) -> StreamedResponse:
        return self

    def __exit__(self, kind: Optional[Type[BaseException]], value: Optional[BaseException], trace: object) -> None:
        self.close()

    def __repr__(self) -> str:
        return f"StreamedResponse(status={self.status})"


@dataclass(frozen=True)
class Origin:
    """Where requests go: scheme, host and port, as http.client connects to them."""

    scheme: str
    host: str
    port: int

    def connect(self, clock: _Clock, context: Optional[ssl.SSLContext]) -> http.client.HTTPConnection:
        """A connection made here, not by http.client: the name's lookup, the TCP connect to each of its addresses and
        then the TLS handshake each get what is left of the try's one clock, so together they never take longer than
        the try."""
        connection = http.client.HTTPSConnection(self.host, self.port) if self.scheme == "https" else http.client.HTTPConnection(self.host, self.port)
        sock = _connect(_resolve(self.host, self.port, clock), clock)
        try:
            if self.scheme == "https":
                sock.settimeout(clock.left())
                sock = (context or ssl.create_default_context()).wrap_socket(sock, server_hostname=self.host)
        except BaseException:
            sock.close()
            raise
        connection.sock = cast(Any, _Socket(sock, clock))
        return connection


def _resolve(host: str, port: int, clock: _Clock) -> List[Tuple[Any, ...]]:
    """The addresses of `host`, looked up within the try's time. getaddrinfo takes no timeout, so it runs on a thread of
    its own, waited for as long as the try has left; past that the try is a timeout, and the lookup is left to end."""
    found: List[Any] = []

    def lookup() -> None:
        try:
            found.append(socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM))
        except BaseException as error:  # noqa: BLE001 - handed to the try, which names it by its code
            found.append(error)

    thread = threading.Thread(target=lookup, name="agentrun-resolve", daemon=True)
    thread.start()
    thread.join(clock.left())
    if not found:
        clock.expired = True
        raise socket.timeout("timed out")
    if isinstance(found[0], BaseException):
        raise found[0]
    addresses: List[Tuple[Any, ...]] = list(found[0])
    if not addresses:
        raise socket.gaierror(socket.EAI_NONAME, "no address")
    return addresses


def _connect(addresses: Sequence[Tuple[Any, ...]], clock: _Clock) -> socket.socket:
    """A TCP connection to the first of `addresses` that takes one, each tried with what the try has left. An address
    the host cannot even make a socket for (an IPv6 one on a host with no IPv6) is passed over like one that refuses;
    when none takes a connection, the last one's failure is the try's."""
    failed: Optional[BaseException] = None
    for family, kind, proto, _, address in addresses:
        left = clock.left()  # past the try's end this raises: the try is a timeout
        sock: Optional[socket.socket] = None
        try:
            sock = socket.socket(family, kind, proto)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            sock.settimeout(left)
            sock.connect(address)
            return sock
        except (socket.timeout, TimeoutError):
            if sock is not None:
                sock.close()
            if clock.end - time.monotonic() <= 0:
                clock.expired = True
                raise
            failed = socket.timeout("timed out")
        except OSError as error:
            if sock is not None:
                sock.close()
            failed = error
    raise failed or socket.gaierror(socket.EAI_NONAME, "no address")


class Failure(Exception):
    """A try that failed: its failure's code, whether it ran out of its time, and whether it is final (a failure that is
    not the network's, which another try would only repeat)."""

    def __init__(self, cause: str, late: bool, final: bool = False) -> None:
        super().__init__(cause)
        self.cause = cause
        self.late = late
        self.final = final


def failure_of(error: BaseException, late: bool = False) -> Failure:
    late = late or isinstance(error, (socket.timeout, TimeoutError))
    return Failure("timeout" if late else cause_of(error), late, not isinstance(error, (OSError, http.client.HTTPException)))


def attempt(origin: Origin, method: str, target: str, headers: Sequence[Tuple[str, str]], key: Secret, body: Optional[bytes], end: float, context: Optional[ssl.SSLContext]) -> Response:
    """One request on a connection of its own, ended at `end` (on time.monotonic()), the key in its Authorization
    header: its answer with the head read, or Failure. The header's value is a Secret, so no frame's locals show it."""
    clock = _Clock(end)
    connection: Optional[http.client.HTTPConnection] = None
    try:
        connection = origin.connect(clock, context)
        connection.putrequest(method, target)
        for name, value in headers:
            connection.putheader(name, value)
        connection.putheader("authorization", Secret("Bearer " + key.reveal()))
        if body is not None or method in ("POST", "PUT", "PATCH"):
            connection.putheader("content-length", str(len(body or b"")))
        connection.endheaders(body)
        answer = connection.getresponse()
    except Exception as error:  # noqa: BLE001 - every failure of a try is its outcome, as a code
        if connection is not None:
            connection.close()
        failed = failure_of(error, clock.expired)
    else:
        return Response(connection, answer, clock)
    # Raised here, past the except: a Failure is never chained to what failed, which can hold what the server sent
    # (a BadStatusLine its line, an IncompleteRead its partial body).
    raise failed
