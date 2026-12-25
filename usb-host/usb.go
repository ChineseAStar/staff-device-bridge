package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const vhci = "/sys/devices/platform/vhci_hcd.0/"

var usbName = regexp.MustCompile(`^[1-9][0-9]*-[1-9][0-9]*$`)
var handoff sync.Mutex

type phone struct {
	bus, num, minor int
	status          string
	source          unix.Stat_t
}

func (p *phone) same() bool {
	path := fmt.Sprintf("/dev/bus/usb/%03d/%03d", p.bus, p.num)
	var s unix.Stat_t
	if unix.Lstat(path, &s) != nil || s.Mode&unix.S_IFMT != unix.S_IFCHR || s.Rdev != unix.Mkdev(189, uint32(p.minor)) || !same(p.source, s) {
		return false
	}
	for _, line := range strings.Split(string(get(vhci+"status")), "\n") {
		if p.status == line {
			return true
		}
	}
	return false
}

func enumerate(port int, address, mode, serial string, stop <-chan struct{}) *phone {
	end := time.Now().Add(8500 * time.Millisecond)
	for time.Now().Before(end) {
		select {
		case <-stop:
			return nil
		case <-time.After(75 * time.Millisecond):
		}
		for _, line := range strings.Split(string(get(vhci+"status")), "\n") {
			f := strings.Fields(line)
			if len(f) != 7 || f[0] != "hs" || f[1] != fmt.Sprintf("%04d", port) || f[2] != "006" || f[3] != "003" || f[4] != address || !usbName.MatchString(f[6]) {
				continue
			}
			bus, _ := strconv.Atoi(strings.Split(f[6], "-")[0])
			root := fmt.Sprintf("%susb%d/%s/", vhci, bus, f[6])
			attr := func(path string) string { v, _ := os.ReadFile(root + path); return strings.TrimSuffix(string(v), "\n") }
			iface := f[6] + ":1.0/"
			proto := "01"
			if mode == "fastboot" {
				proto = "03"
			}
			if attr("serial") != serial || attr("busnum") != strconv.Itoa(bus) || strings.TrimSpace(attr("bNumInterfaces")) != "1" || attr(iface+"bInterfaceClass") != "ff" || attr(iface+"bInterfaceSubClass") != "42" || attr(iface+"bInterfaceProtocol") != proto {
				continue
			}
			num, e := strconv.Atoi(attr("devnum"))
			minor := (bus-1)*128 + num - 1
			if e != nil || bus < 1 || num < 2 || num > 127 || attr("dev") != fmt.Sprintf("189:%d", minor) {
				continue
			}
			p := &phone{bus: bus, num: num, minor: minor, status: line}
			if unix.Lstat(fmt.Sprintf("/dev/bus/usb/%03d/%03d", bus, num), &p.source) == nil && p.same() {
				return p
			}
		}
	}
	fmt.Println("USB enumeration timed out")
	return nil
}

func attach(address string) (net.Conn, int) {
	handoff.Lock()
	defer handoff.Unlock()
	num, e := strconv.ParseUint(address, 16, 32)
	must(e)
	ensure(num > 0)
	port := -1
	for _, line := range strings.Split(string(get(vhci+"status")), "\n") {
		f := strings.Fields(line)
		if len(f) != 7 || f[0] != "hs" {
			continue
		}
		if f[2] == "006" && f[4] == address {
			return nil, -1
		}
		if f[2] == "004" && port < 0 {
			port, e = strconv.Atoi(f[1])
			must(e)
		}
	}
	if port < 0 {
		return nil, -1
	}
	// Use a private stream pair to terminate the imported USB device on any broker exit.
	pair, e := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	must(e)
	defer unix.Close(pair[0])
	f := os.NewFile(uintptr(pair[1]), "staff-device-usb")
	defer f.Close()
	c, e := net.FileConn(f)
	must(e)
	ctl, e := os.OpenFile(vhci+"attach", os.O_WRONLY, 0)
	if e != nil {
		c.Close()
		must(e)
	}
	defer ctl.Close()
	_, e = fmt.Fprintf(ctl, "%d %d %d 3", port, pair[0], num)
	if e != nil {
		fmt.Println("VHCI refused USB import")
		c.Close()
		return nil, -1
	}
	return c, port
}

func negotiate(remote net.Conn, addr string) bool {
	bus, e := strconv.ParseUint(addr, 16, 32)
	if e != nil {
		return false
	}
	var req [40]byte
	binary.BigEndian.PutUint32(req[:], 0x01118003)
	copy(req[8:], addr)
	if _, e = remote.Write(req[:]); e != nil {
		return false
	}
	var head, want [320]byte
	if _, e = io.ReadFull(remote, head[:]); e != nil {
		return false
	}
	binary.BigEndian.PutUint32(want[:], 0x01110003)
	copy(want[8:], "/usb/"+addr)
	copy(want[264:], addr)
	binary.BigEndian.PutUint32(want[296:], uint32(bus>>16))
	binary.BigEndian.PutUint32(want[300:], uint32(bus&65535))
	binary.BigEndian.PutUint32(want[304:], 3)
	copy(want[308:314], head[308:314])
	copy(want[317:], []byte{1, 1, 1})
	return bytes.Equal(want[:], head[:])
}
