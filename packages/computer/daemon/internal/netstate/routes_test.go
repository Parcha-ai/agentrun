package netstate_test

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"

	"github.com/Parcha-ai/agentrun/packages/computer/daemon/internal/netstate"
)

// routeMessage is one RTM_NEWROUTE message as the kernel dumps it: the header, the rtmsg, then RTA_DST (when dst is
// given), RTA_OIF (when oif is not zero) and RTA_TABLE.
func routeMessage(family byte, dst net.IP, prefix byte, kind byte, table uint32, oif uint32) []byte {
	attr := func(kind uint16, value []byte) []byte {
		out := make([]byte, 4, 4+len(value)+3)
		binary.NativeEndian.PutUint16(out[0:2], uint16(4+len(value)))
		binary.NativeEndian.PutUint16(out[2:4], kind)
		out = append(out, value...)
		for len(out)%4 != 0 {
			out = append(out, 0)
		}
		return out
	}
	table8 := byte(table)
	if table > 255 {
		table8 = 252 // RT_TABLE_COMPAT: the real table is in RTA_TABLE
	}
	body := []byte{family, prefix, 0, 0, table8, 2 /* proto kernel */, 0 /* scope */, kind, 0, 0, 0, 0}
	if dst != nil {
		body = append(body, attr(syscall.RTA_DST, dst)...)
	}
	if oif != 0 {
		body = append(body, attr(syscall.RTA_OIF, binary.NativeEndian.AppendUint32(nil, oif))...)
	}
	body = append(body, attr(15 /* RTA_TABLE */, binary.NativeEndian.AppendUint32(nil, table))...)
	header := make([]byte, syscall.NLMSG_HDRLEN)
	binary.NativeEndian.PutUint32(header[0:4], uint32(syscall.NLMSG_HDRLEN+len(body)))
	binary.NativeEndian.PutUint16(header[4:6], syscall.RTM_NEWROUTE)
	binary.NativeEndian.PutUint16(header[6:8], syscall.NLM_F_MULTI)
	return append(header, body...)
}

// done is the dump's NLMSG_DONE.
func done() []byte {
	header := make([]byte, syscall.NLMSG_HDRLEN+4)
	binary.NativeEndian.PutUint32(header[0:4], uint32(len(header)))
	binary.NativeEndian.PutUint16(header[4:6], syscall.NLMSG_DONE)
	return header
}

func names(index int) string {
	return map[int]string{1: "lo", 2: "eth0"}[index]
}

// A dump reads back as the kernel wrote it: each route's family, destination prefix, type, table and interface. A route
// with no RTA_DST is to the family's whole space (0.0.0.0/0, ::/0), the default; one with no RTA_OIF leaves by no
// interface (""); an index no interface holds is named by its number.
func TestParseRoutesReadsEachRouteOfTheDump(t *testing.T) {
	var data []byte
	data = append(data, routeMessage(syscall.AF_INET, net.IPv4(127, 0, 0, 0).To4(), 8, 2 /* local */, 255, 1)...)
	data = append(data, routeMessage(syscall.AF_INET, nil, 0, 1 /* unicast */, 254, 2)...)
	data = append(data, routeMessage(syscall.AF_INET6, nil, 0, 7 /* unreachable */, 254, 1)...)
	data = append(data, routeMessage(syscall.AF_INET6, net.ParseIP("2001:db8::"), 32, 1, 254, 9)...)
	data = append(data, routeMessage(syscall.AF_INET6, net.ParseIP("::1"), 128, 6 /* blackhole */, 1000, 0)...)
	data = append(data, done()...)
	got, err := netstate.ParseRoutes(data, names)
	if err != nil {
		t.Fatal(err)
	}
	want := []netstate.Route{
		{Family: "inet", Dst: "127.0.0.0/8", Type: "local", Table: 255, Iface: "lo"},
		{Family: "inet", Dst: "0.0.0.0/0", Type: "unicast", Table: 254, Iface: "eth0"},
		{Family: "inet6", Dst: "::/0", Type: "unreachable", Table: 254, Iface: "lo"},
		{Family: "inet6", Dst: "2001:db8::/32", Type: "unicast", Table: 254, Iface: "#9"},
		{Family: "inet6", Dst: "::1/128", Type: "blackhole", Table: 1000, Iface: ""},
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("routes:\n got  %v\n want %v", got, want)
	}
}

// A dump the kernel ends in an error is no list of routes: its errno, in words, never an empty list.
func TestParseRoutesRefusesADumpThatEndsInAnError(t *testing.T) {
	message := make([]byte, syscall.NLMSG_HDRLEN+4)
	binary.NativeEndian.PutUint32(message[0:4], uint32(len(message)))
	binary.NativeEndian.PutUint16(message[4:6], syscall.NLMSG_ERROR)
	errno := int32(-int32(syscall.EOPNOTSUPP))
	binary.NativeEndian.PutUint32(message[syscall.NLMSG_HDRLEN:], uint32(errno))
	if got, err := netstate.ParseRoutes(message, names); err == nil || !strings.Contains(err.Error(), "not supported") {
		t.Fatalf("a dump ended in EOPNOTSUPP read back %v, %v; want the error", got, err)
	}
	if got, err := netstate.ParseRoutes([]byte{1, 2, 3}, names); err == nil {
		t.Fatalf("three bytes read back %v; want an error", got)
	}
	cut := routeMessage(syscall.AF_INET, nil, 0, 1, 254, 2)
	if got, err := netstate.ParseRoutes(cut, names); err == nil || !strings.Contains(err.Error(), "NLMSG_DONE") {
		t.Fatalf("a dump with no NLMSG_DONE read back %v, %v; want an error saying it was cut short", got, err)
	}
}

// routesChildArg runs this test binary as routesChild (TestMain).
const routesChildArg = "routes-child"

// routesChild, in a network namespace of its own: lo brought up, then the namespace's routes printed as one JSON line at
// each of three stages: fresh; with an unreachable default route for each family; with a default route through lo for
// each family (the unreachable ones replaced). Exit 3 with "refused <why>" when a stage cannot be set up.
func routesChild() int {
	if err := netstate.LoopbackUp(); err != nil {
		fmt.Println("refused", err)
		return 3
	}
	print := func() bool {
		routes, err := netstate.Routes()
		if err != nil {
			fmt.Println("refused", err)
			return false
		}
		line, _ := json.Marshal(routes)
		fmt.Println(string(line))
		return true
	}
	ip := func(args ...string) bool {
		if out, err := exec.Command("ip", args...).CombinedOutput(); err != nil {
			fmt.Println("refused ip", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
			return false
		}
		return true
	}
	if !print() {
		return 3
	}
	if !ip("route", "add", "unreachable", "default") || !ip("-6", "route", "add", "unreachable", "default") || !print() {
		return 3
	}
	if !ip("route", "replace", "default", "dev", "lo") || !ip("-6", "route", "replace", "default", "dev", "lo") || !print() {
		return 3
	}
	return 0
}

// routesOf is the stage's routes, from its JSON line.
func routesOf(t *testing.T, line string) []netstate.Route {
	t.Helper()
	var routes []netstate.Route
	if err := json.Unmarshal([]byte(line), &routes); err != nil {
		t.Fatalf("not a list of routes: %q: %v", line, err)
	}
	return routes
}

// defaults is each family's routes to its whole space (prefix length 0), as "family type iface".
func defaults(routes []netstate.Route) []string {
	found := []string{}
	for _, route := range routes {
		if strings.HasSuffix(route.Dst, "/0") {
			found = append(found, route.Family+" "+route.Type+" "+route.Iface)
		}
	}
	return found
}

// Routes reads a real network namespace's routes over rtnetlink, as the computer's own user does in its own: a fresh one
// with lo up holds only the loopback's routes and no default; an unreachable default route reads back unreachable, for
// each family; a default route through lo reads back unicast. The namespace is made as root of an unprivileged user
// namespace (init's own fence); a host that gives this user none skips it.
func TestRoutesReadsANetworkNamespacesRoutesOverRtnetlink(t *testing.T) {
	if _, err := exec.LookPath("ip"); err != nil {
		t.Skip("no ip (iproute2) on this host to add the routes")
	}
	cmd := exec.Command(os.Args[0], routesChildArg)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:  syscall.CLONE_NEWUSER | syscall.CLONE_NEWNET,
		UidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
		GidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}},
	}
	out, err := cmd.Output()
	text := strings.TrimSpace(string(out))
	if err != nil && (text == "" || strings.Contains(text, "operation not permitted")) {
		t.Skipf("this host gives this user no user namespace with a network namespace it may route in (%v: %s)", err, text)
	}
	if err != nil {
		t.Fatalf("the routes child: %v, %q", err, text)
	}
	lines := strings.Split(text, "\n")
	if len(lines) != 3 {
		t.Fatalf("want three stages, got %q", text)
	}
	fresh := routesOf(t, lines[0])
	if got := defaults(fresh); len(got) != 0 {
		t.Fatalf("a fresh namespace read back default routes %v; want none", got)
	}
	for _, route := range fresh {
		if route.Iface != "lo" {
			t.Fatalf("a fresh namespace read back a route not on lo: %+v (all: %+v)", route, fresh)
		}
	}
	if !strings.Contains(lines[0], `"127.0.0.0/8"`) && !strings.Contains(lines[0], `"127.0.0.1/32"`) {
		t.Fatalf("a fresh namespace with lo up read back none of the loopback's own routes: %s", lines[0])
	}
	// Linux keeps an IPv4 reject route on no interface, and an IPv6 one on lo.
	if got, want := strings.Join(defaults(routesOf(t, lines[1])), ","), "inet unreachable ,inet6 unreachable lo"; got != want {
		t.Fatalf("unreachable defaults read back %q; want %q", got, want)
	}
	if got, want := strings.Join(defaults(routesOf(t, lines[2])), ","), "inet unicast lo,inet6 unicast lo"; got != want {
		t.Fatalf("defaults through lo read back %q; want %q", got, want)
	}
}
