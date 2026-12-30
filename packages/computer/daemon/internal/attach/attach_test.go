package attach

import (
	"bufio"
	"context"
	"encoding/binary"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeInit listens where init would and answers each line with itself, as `ok <line>`, until its input ends.
func fakeInit(t *testing.T) string {
	socket, _ := listenInit(t, func(conn net.Conn) {
		lines := bufio.NewScanner(conn)
		for lines.Scan() {
			_, _ = conn.Write([]byte("ok " + lines.Text() + "\n"))
		}
	})
	return socket
}

// listenInit listens where init would and serves each connection with serve, closing it after; closing the listener
// is init ending.
func listenInit(t *testing.T, serve func(net.Conn)) (string, net.Listener) {
	socket := filepath.Join(t.TempDir(), "computerd.sock")
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				serve(conn)
			}()
		}
	}()
	return socket, l
}

// server answers the nth upgrade (from 0) with sockets[n]: an HTTP status to refuse it, or what the server does over the
// socket. It records the close code of each socket the client closed.
type server struct {
	t       *testing.T
	sockets []func(conn net.Conn, r *bufio.Reader) int
	dials   atomic.Int32
	mu      sync.Mutex
	closes  []int
	// named are the header lines of every upgrade's answer; a silent one, by its dial's number, is taken and never answered.
	named  []string
	silent map[int]bool
}

func (s *server) start() *httptest.Server {
	var refuse http.Handler = http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		n := int(s.dials.Add(1)) - 1
		if n >= len(s.sockets) {
			http.Error(w, "no more", http.StatusServiceUnavailable)
			return
		}
		if s.silent[n] {
			<-req.Context().Done()
			return
		}
		if status := s.sockets[n](nil, nil); status != 0 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "the server's words", status)
			return
		}
		upgrading(s.t, func(conn net.Conn, r *bufio.Reader) {
			s.sockets[n](conn, r)
			for {
				frame, err := readClient(r)
				if err != nil {
					return
				}
				if frame.op == opClose && len(frame.payload) >= 2 {
					s.mu.Lock()
					s.closes = append(s.closes, int(binary.BigEndian.Uint16(frame.payload)))
					s.mu.Unlock()
					return
				}
			}
		}, s.named...)(w, req)
	})
	srv := httptest.NewServer(ours(refuse))
	s.t.Cleanup(srv.Close)
	return srv
}

// ours answers a request for / with 404 and hands every other to h. No client under test asks for /, but a port watcher
// on the machine running the tests may GET / on each new loopback listener, and a test server that counts or records
// what it was sent must not take that for the client's.
func ours(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/" {
			http.NotFound(w, req)
			return
		}
		h.ServeHTTP(w, req)
	})
}

// refuse is a socket refused at the upgrade with status.
func refuse(status int) func(net.Conn, *bufio.Reader) int {
	return func(net.Conn, *bufio.Reader) int { return status }
}

// greetThenClose sends a message, checks init's answer came back over the socket, then closes with code.
func greetThenClose(t *testing.T, code int) func(net.Conn, *bufio.Reader) int {
	return func(conn net.Conn, r *bufio.Reader) int {
		if conn == nil {
			return 0
		}
		_, _ = conn.Write(serverFrame(true, opText, []byte(`{"id":1}`)))
		if got, err := readClient(r); err != nil || string(got.payload) != `ok {"id":1}` {
			t.Errorf("init's answer over the socket: %q, %v", got.payload, err)
		}
		_, _ = conn.Write(closeFrame(code, "the server's reason"))
		return 0
	}
}

// lines is a log's output, safe to write from any goroutine.
type lines struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lines) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

// run runs attach against s with a fake init, and gives its exit code and log.
func run(t *testing.T, s *server, ctx context.Context, socket string) (int, string) {
	srv := s.start()
	out := &lines{}
	cfg := Config{URL: wsURL(srv), Token: testToken, Socket: socket, Steady: time.Minute, Delay: func(int) time.Duration { return 10 * time.Millisecond }}
	cfg.Options = testOptions()
	cfg.MaxMessage = 1 << 20
	code := Run(ctx, cfg, log.New(out, "computerd: ", log.LstdFlags))
	out.mu.Lock()
	defer out.mu.Unlock()
	return code, out.b.String()
}

// closedBy waits for the server to read the client's close with code.
func closedBy(t *testing.T, s *server, code int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		s.mu.Lock()
		closes := append([]int(nil), s.closes...)
		s.mu.Unlock()
		if len(closes) == 1 && closes[0] == code {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the server read the closes %v, want [%d]", closes, code)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestADialRedialAndRefusalNeverLogTheToken(t *testing.T) {
	s := &server{t: t, sockets: []func(net.Conn, *bufio.Reader) int{greetThenClose(t, CloseGoingAway), refuse(http.StatusBadGateway), greetThenClose(t, CloseReplaced), refuse(http.StatusUnauthorized)}}
	code, log := run(t, s, context.Background(), fakeInit(t))
	if code != ExitUnauthorized || s.dials.Load() != 4 {
		t.Fatalf("exit %d after %d dials, want %d after 4: %s", code, s.dials.Load(), ExitUnauthorized, log)
	}
	for _, want := range []string{"attached to ws://", "closed 1001 by the server", "refused the upgrade: 502", "closed 4409 by the server", "refused the upgrade: 401 the server's words", "stops dialing"} {
		if !strings.Contains(log, want) {
			t.Errorf("the log says no %q: %s", want, log)
		}
	}
	if strings.Contains(log, testToken[len("art_"):]) {
		t.Fatalf("the log holds the token: %s", log)
	}
}

func TestTheCloseCodesThatStopIt(t *testing.T) {
	for _, tc := range []struct {
		socket func(net.Conn, *bufio.Reader) int
		exit   int
	}{
		{greetThenClose(t, CloseUnauthorized), ExitUnauthorized},
		{greetThenClose(t, CloseMismatch), ExitMismatch},
		{greetThenClose(t, CloseVersion), ExitVersion},
		{refuse(http.StatusUpgradeRequired), ExitVersion},
	} {
		s := &server{t: t, sockets: []func(net.Conn, *bufio.Reader) int{tc.socket}}
		if code, log := run(t, s, context.Background(), fakeInit(t)); code != tc.exit || s.dials.Load() != 1 {
			t.Fatalf("exit %d after %d dials, want %d after 1: %s", code, s.dials.Load(), tc.exit, log)
		}
	}
}

func TestWithNoInitItNeverDialsAndExits1(t *testing.T) {
	s := &server{t: t, sockets: []func(net.Conn, *bufio.Reader) int{func(net.Conn, *bufio.Reader) int { return 0 }}}
	code, log := run(t, s, context.Background(), filepath.Join(t.TempDir(), "none.sock"))
	if code != ExitInitGone || s.dials.Load() != 0 || !strings.Contains(log, "no daemon listens") {
		t.Fatalf("exit %d after %d dials: %s", code, s.dials.Load(), log)
	}
}

func TestWhenInitHangsUpItClosesWith1011AndExits1(t *testing.T) {
	socket, _ := listenInit(t, func(net.Conn) {})
	s := &server{t: t, sockets: []func(net.Conn, *bufio.Reader) int{func(net.Conn, *bufio.Reader) int { return 0 }}}
	code, log := run(t, s, context.Background(), socket)
	if code != ExitInitGone || !strings.Contains(log, "closed the connection") {
		t.Fatalf("exit %d: %s", code, log)
	}
	closedBy(t, s, CloseInternal)
}

func TestWhenInitEndsWhileTheServerIsDownItStopsDialing(t *testing.T) {
	socket, l := listenInit(t, func(net.Conn) {})
	s := &server{t: t}
	for range 3 {
		s.sockets = append(s.sockets, refuse(http.StatusBadGateway))
	}
	// init reaches its deadline while the third dial is refused.
	s.sockets[2] = func(net.Conn, *bufio.Reader) int {
		l.Close()
		return http.StatusBadGateway
	}
	code, log := run(t, s, context.Background(), socket)
	if code != ExitInitGone || s.dials.Load() != 3 || !strings.Contains(log, "no daemon listens") {
		t.Fatalf("exit %d after %d dials, want %d after 3: %s", code, s.dials.Load(), ExitInitGone, log)
	}
}

func TestAStopClosesWith1001AndExits0(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	held := make(chan struct{})
	// Once init's answer came back, the socket is carried: the stop comes then.
	s := &server{t: t, sockets: []func(net.Conn, *bufio.Reader) int{func(conn net.Conn, r *bufio.Reader) int {
		if conn != nil {
			_, _ = conn.Write(serverFrame(true, opText, []byte(`{"id":1}`)))
			if _, err := readClient(r); err != nil {
				t.Error(err)
			}
			close(held)
		}
		return 0
	}}}
	go func() {
		<-held
		cancel()
	}()
	if code, log := run(t, s, ctx, fakeInit(t)); code != ExitStopped {
		t.Fatalf("exit %d: %s", code, log)
	}
	closedBy(t, s, CloseGoingAway)
}

func TestTheRedialDelayDoublesToAMinuteLessUpToAFifth(t *testing.T) {
	for attempt, base := range []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 32 * time.Second, time.Minute, time.Minute} {
		for range 50 {
			if d := RedialDelay(attempt); d > base || d < base*4/5 {
				t.Fatalf("attempt %d waits %s, outside (%s, %s]", attempt, d, base*4/5, base)
			}
		}
	}
	if d := RedialDelay(1000); d > time.Minute || d < 48*time.Second {
		t.Fatalf("attempt 1000 waits %s", d)
	}
}

func TestAMoveIsDialedAgainAtOnceAndIsNotCounted(t *testing.T) {
	now := time.Unix(0, 0)
	w := redialWait{steady: time.Minute, delay: func(attempt int) time.Duration { return time.Second << min(attempt, 6) }}
	after := func(code int, up time.Duration, want ...int) {
		t.Helper()
		for n, seconds := range want {
			now = now.Add(time.Second)
			if got := w.after(code, up, now); got != time.Duration(seconds)*time.Second {
				t.Fatalf("wait %d after %d is %s, want %d s", n, code, got, seconds)
			}
		}
	}
	after(CloseMoved, 0, 1, 1, 1, 1)
	after(0, 0, 1, 2)
	after(CloseMoved, 0, 1, 1)
	after(CloseGoingAway, 0, 4)
	after(CloseMoved, 0, 1, 1, 1, 1)
	// The eleventh within a minute, and those after it, wait as after any close.
	after(CloseMoved, 0, 8, 16)
	after(0, 0, 32)
	now = now.Add(2 * time.Minute)
	after(CloseMoved, 0, 64)
	// Until a socket has stood a minute.
	after(CloseMoved, time.Minute, 1, 1)
	after(0, 0, 1)
}

// The close the server sent is what counts, over a socket: a first wait after each move, and the longer ones after others.
func TestAMoveOverASocket(t *testing.T) {
	moved := greetThenClose(t, CloseMoved)
	s := &server{t: t, sockets: []func(net.Conn, *bufio.Reader) int{moved, moved, greetThenClose(t, CloseGoingAway), moved, refuse(http.StatusBadGateway), refuse(http.StatusUnauthorized)}}
	srv := s.start()
	var asked []int
	cfg := Config{URL: wsURL(srv), Token: testToken, Socket: fakeInit(t), Steady: time.Minute, Delay: func(attempt int) time.Duration {
		asked = append(asked, attempt)
		return time.Millisecond
	}}
	cfg.Options = testOptions()
	cfg.MaxMessage = 1 << 20
	if code := Run(context.Background(), cfg, log.New(&lines{}, "", 0)); code != ExitUnauthorized || !slices.Equal(asked, []int{0, 0, 0, 0, 1}) {
		t.Fatalf("exit %d, waits of the redials %v", code, asked)
	}
}

func TestTheServersLongestWaitIsTakenFrom1To60SecondsAlone(t *testing.T) {
	for value, want := range map[string]time.Duration{
		"10": 10 * time.Second, "1": time.Second, "60": time.Minute,
		"": 0, "0": 0, "-5": 0, "61": 0, "3600": 0, "99999999999999999999": 0, "10s": 0, "1.5": 0, "ten": 0, "10, 20": 0,
	} {
		if got := redialMaxOf(http.Header{redialMaxHeader: {value}}); got != want {
			t.Errorf("%q bounds the wait by %s, want %s", value, got, want)
		}
	}
	if got := redialMaxOf(http.Header{}); got != 0 {
		t.Errorf("an answer without the header bounds the wait by %s", got)
	}
}

func TestAWaitOverTheServersLongestIsThatLessUpToAFifthAtRandom(t *testing.T) {
	waits := map[time.Duration]bool{}
	for range 200 {
		for attempt := range 12 {
			d := atMost(RedialDelay(attempt), 10*time.Second)
			if d > 10*time.Second || (attempt >= 4 && d < 8*time.Second) {
				t.Fatalf("attempt %d waits %s", attempt, d)
			}
			if attempt == 11 {
				waits[d] = true
			}
		}
	}
	if len(waits) < 100 {
		t.Fatalf("200 machines wait %d different times: they return together", len(waits))
	}
	if d := atMost(time.Minute, 0); d != time.Minute {
		t.Fatalf("with no longest wait named, a minute's wait is %s", d)
	}
}

// waitsOf runs attach with waits of a minute against a server whose answers name named, until it is refused for good, and
// gives how long that took: refusals after the first socket are waited for at the bound it named.
func waitsOf(t *testing.T, s *server, stopAfter time.Duration) (int, time.Duration, string) {
	srv := s.start()
	out := &lines{}
	ctx, cancel := context.WithTimeout(context.Background(), stopAfter)
	defer cancel()
	cfg := Config{URL: wsURL(srv), Token: testToken, Socket: fakeInit(t), Steady: time.Minute, Delay: func(int) time.Duration { return time.Minute }}
	cfg.Options = testOptions()
	cfg.MaxMessage = 1 << 20
	began := time.Now()
	code := Run(ctx, cfg, log.New(out, "", 0))
	took := time.Since(began)
	out.mu.Lock()
	defer out.mu.Unlock()
	return code, took, out.b.String()
}

func TestTheServersLongestWaitHoldsWhileItIsAwayAndA401StillEndsIt(t *testing.T) {
	s := &server{t: t, named: []string{"Agentrun-Redial-Max: 1"}, sockets: []func(net.Conn, *bufio.Reader) int{greetThenClose(t, CloseGoingAway), refuse(http.StatusBadGateway), refuse(http.StatusServiceUnavailable), refuse(http.StatusUnauthorized)}}
	code, took, log := waitsOf(t, s, 30*time.Second)
	if code != ExitUnauthorized || s.dials.Load() != 4 || took < 3*800*time.Millisecond {
		t.Fatalf("exit %d after %d dials in %s, want %d after 4, three waits of about 1 s: %s", code, s.dials.Load(), took, ExitUnauthorized, log)
	}
}

func TestAServerThatNamesNoLongestWaitLeavesTheWaitsAsTheyAre(t *testing.T) {
	s := &server{t: t, sockets: []func(net.Conn, *bufio.Reader) int{greetThenClose(t, CloseGoingAway), refuse(http.StatusUnauthorized)}}
	code, _, log := waitsOf(t, s, 3*time.Second)
	if code != ExitStopped || s.dials.Load() != 1 || !strings.Contains(log, "again in 1m0s") {
		t.Fatalf("exit %d after %d dials: %s", code, s.dials.Load(), log)
	}
}

func TestADialNobodyAnswersTakesNoLongerThanTheServersLongestWait(t *testing.T) {
	s := &server{t: t, named: []string{"Agentrun-Redial-Max: 1"}, silent: map[int]bool{1: true}, sockets: []func(net.Conn, *bufio.Reader) int{greetThenClose(t, CloseGoingAway), nil, refuse(http.StatusUnauthorized)}}
	code, took, log := waitsOf(t, s, 25*time.Second)
	if code != ExitUnauthorized || s.dials.Load() != 3 || took > 20*time.Second {
		t.Fatalf("exit %d after %d dials in %s, want %d after 3, the silent one given up after 1 s: %s", code, s.dials.Load(), took, ExitUnauthorized, log)
	}
}

func TestFromEnvRefusesAMissingOrMalformedURLOrTokenWithoutSayingIt(t *testing.T) {
	// No token file: an empty AGENTRUN_ATTACH_TOKEN finds none to read.
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	for _, tc := range [][2]string{
		{"", testToken},
		{"https://agentrun.example.com/v2/computers/attach", testToken},
		{"wss://host%zz/v2/computers/attach", testToken},
		{"wss:///v2/computers/attach", testToken},
		{"wss://agentrun.example.com", testToken},
		{"wss://agentrun.example.com/v2/computers/attach", ""},
		{"wss://agentrun.example.com/v2/computers/attach", "art_" + strings.Repeat("A", 64)},
		// 32 bytes in hex: no machine token. A server minted one for a hosted machine before tokens had one shape, and
		// that machine runs the computerd its server served then.
		{"wss://agentrun.example.com/v2/computers/attach", "art_" + strings.Repeat("0f", 32)},
		{"wss://agentrun.example.com/v2/computers/attach", testToken + "\r\nX-Other: 1"},
	} {
		t.Setenv(URLEnv, tc[0])
		t.Setenv(TokenEnv, tc[1])
		_, err := FromEnv("/run/agentrun/computerd.sock", subprotocol, 1<<20)
		if err == nil || (tc[1] != "" && strings.Contains(err.Error(), tc[1])) {
			t.Fatalf("%q: %v", tc, err)
		}
	}
	t.Setenv(URLEnv, "wss://agentrun.example.com/v2/computers/attach")
	t.Setenv(TokenEnv, testToken)
	cfg, err := FromEnv("/run/agentrun/computerd.sock", subprotocol, 1<<20)
	if err != nil || cfg.Heartbeat != 20*time.Second || cfg.Idle != time.Minute || cfg.Steady != time.Minute || cfg.Options.Token != testToken {
		t.Fatalf("%+v, %v", cfg, err)
	}
}
