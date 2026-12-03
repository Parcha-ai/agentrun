package netstate

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"syscall"
	"unsafe"
)

// Route is one route of the calling thread's network namespace as rtnetlink dumps it: its family (inet or inet6), its
// destination prefix (0.0.0.0/0 or ::/0 for a default route), its type (unicast, local, broadcast, unreachable,
// blackhole, prohibit and the rest, as `ip route` names them), its table, and the interface it leaves by: "" when it
// names none, "#<index>" when no interface holds the index it names.
type Route struct {
	Family string `json:"family"`
	Dst    string `json:"dst"`
	Type   string `json:"type"`
	Table  int    `json:"table"`
	Iface  string `json:"iface"`
}

// rtaTable is RTA_TABLE, which the syscall package leaves out: the route's table where it does not fit rtm_table's byte.
const rtaTable = 15

// routeTypes are the kernel's route types (RTN_*), by the names `ip route` gives them.
var routeTypes = []string{"unspec", "unicast", "local", "broadcast", "anycast", "multicast", "blackhole", "unreachable", "prohibit", "throw", "nat", "xresolve"}

// Routes dumps the calling thread's network namespace's routes over rtnetlink (RTM_GETROUTE), every table, IPv4 then
// IPv6. Read over netlink, never from /proc/net: /proc/net/ipv6_route lists the kernel's reject entry as "::/0" on every
// Linux namespace, and gVisor serves it as an empty file. A dump the kernel refuses is an error in words, never an empty
// list.
func Routes() ([]Route, error) {
	// The interfaces' names, read once: net.InterfaceByIndex dumps every link for each index it is asked.
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil, fmt.Errorf("cannot list the interfaces the routes name: %w", err)
	}
	byIndex := make(map[int]string, len(ifaces))
	for _, iface := range ifaces {
		byIndex[iface.Index] = iface.Name
	}
	nameOf := func(index int) string { return byIndex[index] }
	routes := []Route{}
	for _, family := range []int{syscall.AF_INET, syscall.AF_INET6} {
		data, err := syscall.NetlinkRIB(syscall.RTM_GETROUTE, family)
		if err != nil {
			return nil, fmt.Errorf("cannot dump the %s routes over rtnetlink: %w", familyName(byte(family)), err)
		}
		got, err := ParseRoutes(data, nameOf)
		if err != nil {
			return nil, fmt.Errorf("cannot read the %s routes rtnetlink dumped: %w", familyName(byte(family)), err)
		}
		routes = append(routes, got...)
	}
	return routes, nil
}

func familyName(family byte) string {
	switch family {
	case syscall.AF_INET:
		return "inet"
	case syscall.AF_INET6:
		return "inet6"
	}
	return fmt.Sprintf("family %d", family)
}

// ParseRoutes reads an RTM_GETROUTE dump (its messages up to NLMSG_DONE), each RTM_NEWROUTE a Route, its interface
// named by nameOf. A dump that ends in NLMSG_ERROR is that error; one with no NLMSG_DONE is an error too.
func ParseRoutes(data []byte, nameOf func(index int) string) ([]Route, error) {
	messages, err := syscall.ParseNetlinkMessage(data)
	if err != nil {
		return nil, err
	}
	routes := []Route{}
	for _, message := range messages {
		switch message.Header.Type {
		case syscall.NLMSG_DONE:
			return routes, nil
		case syscall.NLMSG_ERROR:
			if len(message.Data) < 4 {
				return nil, errors.New("the kernel's error is short")
			}
			return nil, syscall.Errno(-int32(binary.NativeEndian.Uint32(message.Data[0:4])))
		case syscall.RTM_NEWROUTE:
		default:
			continue
		}
		if len(message.Data) < syscall.SizeofRtMsg {
			return nil, errors.New("a route message is shorter than its rtmsg")
		}
		rt := (*syscall.RtMsg)(unsafe.Pointer(&message.Data[0]))
		attrs, err := syscall.ParseNetlinkRouteAttr(&message)
		if err != nil {
			return nil, err
		}
		route := Route{Family: familyName(rt.Family), Table: int(rt.Table), Type: fmt.Sprintf("type %d", rt.Type)}
		if int(rt.Type) < len(routeTypes) {
			route.Type = routeTypes[rt.Type]
		}
		var dst net.IP
		switch rt.Family {
		case syscall.AF_INET:
			dst = net.IPv4zero.To4()
		case syscall.AF_INET6:
			dst = net.IPv6zero
		}
		for _, attr := range attrs {
			switch attr.Attr.Type {
			case syscall.RTA_DST:
				dst = net.IP(attr.Value)
			case syscall.RTA_OIF:
				if len(attr.Value) >= 4 {
					index := int(binary.NativeEndian.Uint32(attr.Value))
					if route.Iface = nameOf(index); route.Iface == "" {
						route.Iface = fmt.Sprintf("#%d", index)
					}
				}
			case rtaTable:
				if len(attr.Value) >= 4 {
					route.Table = int(binary.NativeEndian.Uint32(attr.Value))
				}
			}
		}
		route.Dst = fmt.Sprintf("%s/%d", dst, rt.Dst_len)
		routes = append(routes, route)
	}
	// A dump the kernel ends with NLMSG_DONE: one without it was cut short, so its routes are not all of them.
	return nil, errors.New("the dump ended without NLMSG_DONE, so it may not hold every route")
}
