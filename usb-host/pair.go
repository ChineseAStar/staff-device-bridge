package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// Two distinct open descriptions, both O_PATH, never a USB data FD. Neither
// is a grant. Only the original inode held alive across a crash can witness
// its peer; a path lookup after the crash is not a substitute.
const pins = 2

func pinKeys(m uint32) [pins]string {
	s := strconv.FormatUint(uint64(m), 10)
	return [pins]string{"m" + s, "w" + s}
}

func parsePin(k string) (uint32, bool) {
	if len(k) < 2 || (k[0] != 'm' && k[0] != 'w') {
		return 0, false
	}
	v, e := strconv.ParseUint(k[1:], 10, 32)
	if e != nil || strconv.FormatUint(v, 10) != k[1:] || v%128 == 0 || v%128 > 126 {
		return 0, false
	}
	return uint32(v), true
}

func witness(unit, key string, have map[string]int) bool {
	m, ok := parsePin(key)
	if !ok {
		return false
	}
	for _, k := range ownerKeys {
		if have[k] < 3 {
			return false
		}
	}
	names := pinKeys(m)
	other := names[0]
	if other == key {
		other = names[1]
	}
	if have[other] < 3 {
		return false
	}
	prefix := unit + "+"
	a, ok := ledger[prefix+key]
	b, found := ledger[prefix+other]
	return ok && found && a == b && a.Kind == unix.S_IFCHR && a.Rdev == unix.Mkdev(189, m) && a.Ino != 0 && a.Dev == ledger[prefix+"dev"].Dev
}

// Only during startup and after rollback. Clear a missing pin's inventory
// first. If interrupted again, the surviving pin remains sufficient evidence.
func (w *owner) dropPair(m uint32, have map[string]int) {
	names := pinKeys(m)
	for _, k := range names {
		name := w.unit + "+" + k
		if _, listed := ledger[name]; listed && have[k] < 3 {
			ensure(witness(w.unit, k, have))
			delete(ledger, name)
			saveLedger()
			fmt.Println("STORE LOST-PIN-ACCOUNTED")
		}
	}
	for _, k := range names {
		if have[k] >= 3 {
			w.forget(k)
		}
	}
}

func verifyPin(fd int, dev uint64, m uint32) unix.Stat_t {
	f, e := unix.FcntlInt(uintptr(fd), unix.F_GETFL, 0)
	must(e)
	ensure(f&unix.O_PATH != 0)
	s := stat(fd)
	ensure(s.Dev == dev && s.Mode&unix.S_IFMT == unix.S_IFCHR && s.Rdev == unix.Mkdev(189, m))
	return s
}

func (w *owner) clearPinnedNode(m uint32, fd int) {
	if w.gone() {
		return
	}
	s := verifyPin(fd, stat(w.dev).Dev, m)
	dir := fmt.Sprintf("bus/usb/%03d", m/128+1)
	leaf := fmt.Sprintf("%03d", m%128+1)
	parent, e := unix.Openat2(w.dev, dir, &unix.OpenHow{Flags: flags, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV})
	if os.IsNotExist(e) && s.Nlink == 0 {
		return
	}
	must(e)
	defer unix.Close(parent)
	p := stat(parent)
	ensure(p.Dev == s.Dev && p.Uid == 0 && p.Mode&0022 == 0)
	var actual unix.Stat_t
	e = unix.Fstatat(parent, leaf, &actual, unix.AT_SYMLINK_NOFOLLOW)
	if os.IsNotExist(e) && s.Nlink == 0 {
		return
	}
	must(e)
	// A missing or replaced path never authorizes deletion of the occupant.
	if s.Nlink != 1 || !same(s, actual) || actual.Rdev != s.Rdev || actual.Mode&unix.S_IFMT != unix.S_IFCHR {
		fmt.Println("STORE NODE-CONFLICT")
		panic("node changed")
	}
	ensure(removeSame(parent, leaf, s))
	ensure(stat(fd).Nlink == 0)
}

func pairNodes(w *owner, have map[string]int) (map[uint32]int, int) {
	nodes := map[uint32]int{}
	total := 0
	dev := stat(w.dev).Dev
	for k, fd := range have {
		if !strings.HasPrefix(k, "m") && !strings.HasPrefix(k, "w") {
			continue
		}
		m, ok := parsePin(k)
		ensure(ok)
		s := verifyPin(fd, dev, m)
		if old := nodes[m]; old >= 3 {
			ensure(same(s, stat(old)))
		}
		nodes[m] = fd
		total++
	}
	return nodes, total
}
