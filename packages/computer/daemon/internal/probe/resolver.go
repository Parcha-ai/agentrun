package probe

import (
	"net"
	"os"
	"strings"
)

// ResolvConf is where a program's resolver reads its nameservers: the vendor's own file, since init gives its programs a
// network namespace and no mount namespace.
const ResolvConf = "/etc/resolv.conf"

// DefaultNameservers are glibc's when resolv.conf names none or cannot be read: the loopback, on IPv4 and IPv6.
var DefaultNameservers = []string{"127.0.0.1", "::1"}

// DNSPort is the port a resolver answers on.
const DNSPort = 53

// Nameservers are the resolvers a program asks, as the resolv.conf at path names them: each nameserver line's address
// in order (an IPv6 address's zone dropped), lines that name no address skipped; glibc's default where none is named.
func Nameservers(path string) []string {
	found := []string{}
	text, _ := os.ReadFile(path)
	for _, line := range strings.Split(string(text), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != "nameserver" {
			continue
		}
		address, _, _ := strings.Cut(fields[1], "%")
		if ip := net.ParseIP(address); ip != nil {
			found = append(found, ip.String())
		}
	}
	if len(found) == 0 {
		return append([]string{}, DefaultNameservers...)
	}
	return found
}
