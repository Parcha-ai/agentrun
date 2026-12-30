// Package attach is `computerd attach`: a machine that cannot be reached dials the server's attach socket
// (spec/computer/attach.md) and carries each socket to init's, as `computerd stdio` carries its stdin and stdout, a
// message a line. websocket.go is the client side of RFC 6455 that needs, from the standard library alone.
package attach

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/daemon"
)

// The environment `computerd attach` reads: the attach socket's URL and the machine's token, and, where the machine
// reaches the server only through the operator's relay (a hosted provider's attach egress), the relay's <IPv4>:<port>.
const (
	URLEnv    = "AGENTRUN_ATTACH_URL"
	TokenEnv  = "AGENTRUN_ATTACH_TOKEN"
	EgressEnv = "AGENTRUN_ATTACH_EGRESS"
)

// The exit codes of `computerd attach`.
const (
	ExitStopped      = 0 // SIGTERM or SIGINT: the socket closed with 1001
	ExitInitGone     = 1 // init's socket is gone or closed
	ExitUsage        = 2 // no URL or token, or a malformed one
	ExitUnauthorized = 3 // the server refused the token: 401 at the upgrade, or 4401
	ExitMismatch     = 4 // the machine's hello is not what its token was minted for: 4400
	ExitVersion      = 5 // another protocol version, or a hello its kind does not serve: 426 at the upgrade, or 4426
)

// A machine's token, a hosted machine's or a paired computer's: art_ and 32 bytes in base64url (43 characters).
var tokenPattern = regexp.MustCompile(`^art_[A-Za-z0-9_-]{43}$`)

// Config is what attach runs by: the server, init's socket, and the numbers of attach.md.
type Config struct {
	URL, Token, Socket string
	// TokenFile is the file the token was read from (TokenPath); empty when it came from TokenEnv.
	TokenFile string
	Options
	// Steady is how long a socket stays up before the redial count starts again.
	Steady time.Duration
	// Delay is the wait before redial number attempt, from 0.
	Delay func(attempt int) time.Duration
}

// FromEnv reads the URL and the token, TokenEnv's or else the file pair wrote (ReadToken, at TokenPath), and gives
// attach.md's numbers; an error says what is wrong in words that never hold the token.
func FromEnv(socket, subprotocol string, maxMessage int) (Config, error) {
	cfg := Config{URL: os.Getenv(URLEnv), Token: os.Getenv(TokenEnv), Socket: socket, Steady: time.Minute, Delay: RedialDelay}
	if u, err := url.Parse(cfg.URL); err != nil || (u.Scheme != "ws" && u.Scheme != "wss") || u.Hostname() == "" || u.Path == "" {
		return cfg, fmt.Errorf("%s is the server's attach socket, such as wss://agentrun.example.com/v2/computers/attach", URLEnv)
	}
	if cfg.Token == "" {
		path, err := TokenPath()
		if err == nil {
			cfg.Token, err = ReadToken(path)
		}
		if err != nil {
			return cfg, fmt.Errorf("%s is empty, so attach reads the token pair wrote: %w", TokenEnv, err)
		}
		cfg.TokenFile = path
	}
	if !tokenPattern.MatchString(cfg.Token) {
		return cfg, fmt.Errorf("%s is the machine's token, art_ and 43 base64url characters", TokenEnv)
	}
	egress := os.Getenv(EgressEnv)
	if egress != "" && !egressPattern.MatchString(egress) {
		return cfg, fmt.Errorf("%s is the relay the machine reaches the server through, <IPv4>:<port> such as 192.0.2.40:18443, not %q", EgressEnv, egress)
	}
	cfg.Options = Options{Token: cfg.Token, Subprotocol: subprotocol, MaxMessage: maxMessage, Heartbeat: 20 * time.Second, Idle: time.Minute, Egress: egress}
	return cfg, nil
}

// A relay's address, as the provider checks it (attachEgressOf): an IPv4 address and a port from 1 to 65535, with no
// leading zero in either.
var egressPattern = regexp.MustCompile(`^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d):(?:[1-9]\d{0,3}|[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5])$`)

// via is where a dial goes: the URL, and the relay it goes through when there is one.
func via(cfg Config) string {
	if cfg.Egress == "" {
		return cfg.URL
	}
	return cfg.URL + " through " + cfg.Egress
}

// RedialDelay is attach.md's redialDelay: 1 s doubling to 60 s, less up to a fifth at random.
func RedialDelay(attempt int) time.Duration {
	base := min(time.Minute, time.Second<<min(attempt, 16))
	return base - rand.N(base/5)
}

// redialMaxHeader names, in the server's answer to an upgrade, the longest this machine waits between two dials, in
// whole seconds (attach.md): the server gives it to a machine made for a run, never to a paired computer.
const redialMaxHeader = "Agentrun-Redial-Max"

// redialMaxOf is the wait h names, or 0 when it names none from 1 to 60 s.
func redialMaxOf(h http.Header) time.Duration {
	s, err := strconv.Atoi(h.Get(redialMaxHeader))
	if err != nil || s < 1 || s > 60 {
		return 0
	}
	return time.Duration(s) * time.Second
}

// atMost is wait, or longest less up to a fifth at random where wait is over it; longest 0 bounds nothing.
func atMost(wait, longest time.Duration) time.Duration {
	if longest == 0 || wait <= longest {
		return wait
	}
	return longest - rand.N(longest/5)
}

// movesAMinute is how many moves within a minute are dialed again after at once.
const movesAMinute = 10

// redialWait is attach.md's rule for the wait after each end of a socket, as RedialWait is in src/attach.ts: the delay's
// count starts again after a socket that stood for steady. A move the server announced (CloseMoved) waits the first
// delay and leaves the count as it was; after movesAMinute of those within a minute, a move waits like any other close,
// until a socket has stood for steady.
type redialWait struct {
	delay   func(attempt int) time.Duration
	steady  time.Duration
	attempt int
	moves   []time.Time
	bounded bool
}

// after is the wait after an end at now: code is the close's, 0 for a dial that opened no socket, and up how long the
// socket was open.
func (w *redialWait) after(code int, up time.Duration, now time.Time) time.Duration {
	if up >= w.steady {
		w.attempt, w.bounded = 0, false
	}
	if code == CloseMoved && !w.bounded {
		w.moves = slices.DeleteFunc(w.moves, func(at time.Time) bool { return now.Sub(at) >= time.Minute })
		if len(w.moves) < movesAMinute {
			w.moves = append(w.moves, now)
			return w.delay(0)
		}
		w.bounded = true
	}
	w.attempt++
	return w.delay(w.attempt - 1)
}

// Run dials until the server says stop, ctx ends or init is gone, and gives the exit code. The token goes in the
// upgrade alone: no line logger writes holds it.
func Run(ctx context.Context, cfg Config, logger *log.Logger) int {
	// The longest wait the last upgrade answer named: it holds while the server is away.
	var longest time.Duration
	waits := redialWait{delay: cfg.Delay, steady: cfg.Steady}
	for {
		code, ended, up := once(ctx, cfg, logger, &longest)
		if code >= 0 {
			return code
		}
		closed := 0
		if c := (*Closed)(nil); errors.As(ended, &c) && c.ByServer {
			closed = c.Code
		}
		wait := atMost(waits.after(closed, up, time.Now()), longest)
		logger.Printf("attach: %s; dialing %s again in %s", ended, via(cfg), wait.Round(time.Millisecond))
		select {
		case <-ctx.Done():
			return ExitStopped
		case <-time.After(wait):
		}
	}
}

const (
	stopping   = "the machine's attach is stopping"
	tokenWords = "its token is unknown, revoked or past its end"
)

// once connects to init, dials one socket and carries it to init until either ends. It gives an exit code when attach
// ends here; else -1, why the socket ended or never opened, and how long it was up. A socket that opens sets longest.
func once(ctx context.Context, cfg Config, logger *log.Logger, longest *time.Duration) (int, error, time.Duration) {
	// init first, each time: once init has ended (at its deadline) the machine stops dialing and ends with it, whether
	// the server answers or not.
	initConn, err := daemon.Dial(cfg.Socket)
	if err != nil {
		logger.Printf("attach: no daemon listens at %s (%v): init has ended or never started, so the machine stops dialing", cfg.Socket, err)
		return ExitInitGone, nil, 0
	}
	defer initConn.Close()
	o := cfg.Options
	// A machine told to dial again soon gives one dial no longer than that either.
	o.Within = *longest
	conn, err := Dial(ctx, cfg.URL, o)
	var refused *Refused
	switch {
	case ctx.Err() != nil:
		if conn != nil {
			conn.Close(CloseGoingAway, stopping)
		}
		return ExitStopped, nil, 0
	case errors.As(err, &refused) && refused.Status == 401:
		return stop(logger, ExitUnauthorized, err.Error(), unauthorized(cfg)), nil, 0
	case errors.As(err, &refused) && refused.Status == 426:
		return stop(logger, ExitVersion, err.Error(), "it speaks another protocol version"), nil, 0
	case err != nil:
		return -1, err, 0
	}
	logger.Printf("attach: attached to %s", via(cfg))
	up := time.Now()
	*longest = conn.redialMax
	defer context.AfterFunc(ctx, func() { conn.Close(CloseGoingAway, stopping) })()
	daemon.Carry(initConn, conn, conn)
	// The socket ended first (Carry's input ended), or as the daemon closed: either way the machine dials again.
	closed := conn.Ended()
	switch {
	case ctx.Err() != nil:
		return ExitStopped, nil, 0
	case closed == nil:
		conn.Close(CloseInternal, "the machine's daemon is gone")
		logger.Printf("attach: the daemon at %s closed the connection, so the machine stops dialing", cfg.Socket)
		return ExitInitGone, nil, 0
	case closed.Code == CloseUnauthorized:
		return stop(logger, ExitUnauthorized, closed.Error(), unauthorized(cfg)), nil, 0
	case closed.Code == CloseMismatch:
		return stop(logger, ExitMismatch, closed.Error(), "its hello is not the kind, os or arch its token was minted for"), nil, 0
	case closed.Code == CloseVersion:
		return stop(logger, ExitVersion, closed.Error(), "it speaks another protocol version, or lacks a group its kind needs"), nil, 0
	}
	return -1, closed, time.Since(up)
}

// unauthorized is what a refused token means: a paired machine's (read from its token file) was removed or revoked,
// and its file is what to delete before pairing again.
func unauthorized(cfg Config) string {
	if cfg.TokenFile != "" {
		return fmt.Sprintf("this machine's pairing was removed or revoked: delete %s and pair again", cfg.TokenFile)
	}
	return tokenWords
}

func stop(logger *log.Logger, code int, why, meaning string) int {
	logger.Printf("attach: %s: %s, so the machine stops dialing", why, meaning)
	return code
}
