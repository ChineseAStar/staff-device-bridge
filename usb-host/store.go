// Preserve handles, never credentials or USB/IP streams.
// Following an unclean exit use them only to revoke, never to regrant.
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/cilium/ebpf"
	"golang.org/x/sys/unix"
)

const svc = "staff-device-usb.service"

var fdLock sync.Mutex
var expected int
var enabled bool
var frozen atomic.Bool

// Reserve all recovery handles before setting up a request, without
// creating a node or modifying a policy. Account for concurrent requests
// and don't reuse a slot until the corresponding cleanup is complete.
var budget struct {
	sync.Mutex
	used int
}

func reserve(n int) bool {
	if !enabled || frozen.Load() {
		return false
	}
	budget.Lock()
	defer budget.Unlock()
	// A unit can have a smaller or larger store than at startup. Refuse
	// new work on query failure; never reduce the existing reservations.
	free := capacity() - budget.used
	if free < n {
		fmt.Println("STORE CAPACITY", n, free)
		return false
	}
	budget.used += n
	return true
}

func returned(n int) {
	budget.Lock()
	defer budget.Unlock()
	ensure(n >= 0 && n <= budget.used)
	budget.used -= n
}

func capacity() int {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	v, e := manager.GetUnitTypePropertyContext(ctx, svc, "Service", "FileDescriptorStoreMax")
	if e != nil {
		return 0
	}
	limit, _ := v.Value.Value().(uint32)
	return min(128, int(limit))
}

func notify(text string, fds ...int) {
	dest := os.Getenv("NOTIFY_SOCKET")
	ensure(dest == "/run/systemd/notify")
	fd, e := unix.Socket(unix.AF_UNIX, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
	must(e)
	defer unix.Close(fd)
	var ctl []byte
	if len(fds) > 0 {
		ctl = unix.UnixRights(fds...)
	}
	must(unix.Sendmsg(fd, []byte(text), ctl, &unix.SockaddrUnix{Name: dest}, unix.MSG_DONTWAIT))
}

func size() int {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	p, e := manager.GetUnitTypePropertyContext(ctx, svc, "Service", "NFileDescriptorStore")
	must(e)
	return int(p.Value.Value().(uint32))
}

// Only the exact FD-store state from the last acknowledged operation may be
// extended. A previously reserved request can return after an arbitrary delay.
func roomLocked(need int) bool {
	if frozen.Load() {
		return false
	}
	if size() != expected {
		freezeStore()
		return false
	}
	return need <= capacity()-expected
}

func stillRoom() bool {
	fdLock.Lock()
	defer fdLock.Unlock()
	return roomLocked(pins)
}

// Don't retry ambiguous manager operations, publish additional nodes, or
// remove the only recovery evidence. Live revocation itself does not depend
// on this store. A new generation reconciles the actual inherited handles.
func freezeStore() {
	if frozen.Swap(true) {
		return
	}
	fmt.Println("STORE UNCERTAIN")
	notify("STATUS=DEGRADED: cleanup inventory needs reconciliation")
}

func retained(name string, delta int, fd int, stage string) bool {
	fdLock.Lock()
	defer fdLock.Unlock()
	if !enabled || frozen.Load() {
		return false
	}
	// A failed save or a manager reply which cannot be interpreted is not
	// evidence of success. Do not issue further store updates after it.
	defer func() {
		if v := recover(); v != nil {
			freezeStore()
			panic(v)
		}
	}()
	state, present := ledger[name]
	if delta == 1 {
		ensure(!present)
		if !roomLocked(1) {
			return false
		}
		state = describe(name, fd)
		state.Pending, state.Stage = "add", stage
		ledger[name] = state
		saveLedger()
		notify("FDSTORE=1\nFDPOLL=0\nFDNAME="+name, fd)
	} else {
		ensure(delta == -1 && present)
		if size() != expected {
			freezeStore()
			return false
		}
		state.Pending = "remove"
		ledger[name] = state
		saveLedger()
		notify("FDSTOREREMOVE=1\nFDNAME=" + name)
	}
	next := expected + delta
	for i := 0; i < 30; i++ {
		if size() == next {
			expected = next
			if delta < 0 {
				delete(ledger, name)
			} else {
				state.Pending = ""
				ledger[name] = state
			}
			saveLedger()
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	freezeStore()
	return false
}

func (w *owner) keep(k string, fd int) bool { return retained(w.unit+"+"+k, 1, fd, "") }

func (w *owner) forget(k string) { ensure(retained(w.unit+"+"+k, -1, -1, "")) }

func (w *owner) keepFile(k, path string, want unix.Stat_t) bool {
	fd, e := unix.Openat2(w.dev, path, &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC | unix.O_NOFOLLOW, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV})
	must(e)
	defer unix.Close(fd)
	ensure(same(stat(fd), want))
	return retained(w.unit+"+"+k, 1, fd, path)
}

var ownerKeys = []string{"dev", "local", "cg", "base", "live"}

func (w *owner) keepOwner() {
	ensure(w.keep("dev", w.dev))
	w.saved++
	ensure(w.keepFile("local", w.socketName, w.slot))
	w.saved++
	ensure(w.keep("cg", w.cg))
	w.saved++
	ensure(w.keep("base", w.base.FD()))
	w.saved++
	ensure(w.keep("live", w.live.FD()))
	w.saved++
}

func (w *owner) releaseOwner() {
	for w.saved > 0 {
		w.forget(ownerKeys[w.saved-1])
		w.saved--
	}
}

// A cut can occur before, during, or after the two policy changes. A saved
// node is intent, not proof that either change has completed. Remove only
// permissions backed by these handles and the exact pinned original scope.
func (w *owner) restoreScope(nodes map[uint32]int) {
	d, e := unix.Open(groups+"/"+w.unit, flags, 0)
	must(e)
	defer unix.Close(d)
	ensure(same(stat(d), stat(w.cg)))
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	p, e := manager.GetUnitTypePropertyContext(ctx, w.unit, "Scope", "DeviceAllow")
	must(e)
	var rules []allowed
	must(p.Value.Store(&rules))
	rules = canonical(rules)
	extra := len(rules) - len(original)
	ensure(extra >= 0 && extra <= len(nodes))
	found := map[uint32]bool{}
	for _, r := range rules[:extra] {
		v, e := strconv.ParseUint(strings.TrimPrefix(r.Path, "/dev/char/189:"), 10, 32)
		must(e)
		m := uint32(v)
		ensure(nodes[m] >= 3 && !found[m])
		found[m] = true
		w.minors = append(w.minors, m)
	}
	w.inspectScope()
	curr := w.policy()
	defer curr.Close()
	live := id(curr) == id(w.live)
	ensure(live || id(curr) == id(w.base))
	if extra > 0 {
		w.change(nil, curr)
	}
	if live {
		swap(w.cg, w.live, w.base)
	}
	orig := w.policy()
	defer orig.Close()
	ensure(id(orig) == id(w.base))
}

// A surviving pin can identify a not-yet-published object. Otherwise
// verify the public path, including when the pinned inode is unlinked.
func (w *owner) staged(key string, fd int) bool {
	st := stat(fd)
	name := ledger[w.unit+"+"+key].Stage
	if name == "" {
		return false
	}
	var s unix.Stat_t
	err := unix.Fstatat(w.dev, name, &s, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(err, unix.ENOENT) {
		return false
	}
	must(err)
	ensure(removeSame(w.dev, name, st) && stat(fd).Nlink == 0)
	return true
}

func recovered(unit string, f map[string]int) {
	ensure(containerID.MatchString(unit))
	w := &owner{unit: unit, cg: f["cg"], dev: f["dev"]}
	for _, fd := range f {
		defer unix.Close(fd)
	}
	// Owner handles are stored in order before enabling the client. They are
	// released in reverse order only after full cleanup. Prefixes have no grants.
	count := 0
	for i, key := range ownerKeys {
		if f[key] >= 3 {
			ensure(i == count)
			count++
		}
	}
	ensure(count > 0 && (count == len(ownerKeys) || len(f) == count))
	if f["local"] >= 3 {
		w.slot = stat(f["local"])
		ensure(w.slot.Mode&unix.S_IFMT == unix.S_IFSOCK && w.slot.Dev == stat(w.dev).Dev)
	}
	if count == len(ownerKeys) {
		open := func(fd int) *ebpf.Program {
			cp, e := unix.Dup(fd)
			must(e)
			p, e := ebpf.NewProgramFromFD(cp)
			must(e)
			return p
		}
		w.base = open(f["base"])
		defer w.base.Close()
		ensure(bytes.Equal(raw(w.base), known))
		w.live = open(f["live"])
		defer w.live.Close()
		info, e := w.live.Info()
		must(e)
		ids, ok := info.MapIDs()
		ensure(ok && len(ids) == 1 && info.Type == ebpf.CGroupDevice && info.Name == "staff_usb")
		deadlines, e := ebpf.NewMapFromID(ids[0])
		must(e)
		defer deadlines.Close()
		nodes, pinned := pairNodes(w, f)
		ensure(pinned+count == len(f))
		for m := range nodes {
			if e := deadlines.Delete(m); e != nil && !errors.Is(e, ebpf.ErrKeyNotExist) {
				must(e)
			}
		}
		// The map and the journal must explain every former grant.
		var key uint32
		ensure(errors.Is(deadlines.NextKey(nil, &key), ebpf.ErrKeyNotExist))
		w.rollback(func() { w.restoreScope(nodes) })
		for m, fd := range nodes {
			keys := pinKeys(m)
			k := keys[0]
			if f[k] < 3 {
				k = keys[1]
			}
			if !w.staged(k, fd) {
				w.clearPinnedNode(m, fd)
			}
		}
		for m := range nodes {
			w.dropPair(m, f)
		}
		fmt.Println("STORE RECOVERED ORIGINAL OR RETIRED", len(nodes))
	} else {
		fmt.Println("STORE CLEAN PARTIAL OWNER", count)
	}
	if fd := f["local"]; fd >= 3 && !w.staged("local", fd) {
		ensure(removeSame(w.dev, endpoint, w.slot) && stat(fd).Nlink == 0)
	}
	for i := count - 1; i >= 0; i-- {
		w.forget(ownerKeys[i])
	}
}

func takeOver() {
	enabled = os.Getenv("NOTIFY_SOCKET") != ""
	ensure(enabled)
	n := 0
	if os.Getenv("LISTEN_FDS") != "" {
		ensure(os.Getenv("LISTEN_PID") == strconv.Itoa(os.Getpid()))
		var e error
		n, e = strconv.Atoi(os.Getenv("LISTEN_FDS"))
		must(e)
	}
	ensure(n >= 0 && n <= 128 && size() == n)
	expected = n
	fmt.Println("STORE INHERITED", n)
	reconcileStore(n)
	ensure(!frozen.Load())
	budget.used = expected
	fmt.Println("STORE LIMIT", capacity(), "USED", budget.used)
	if len(blocked) > 0 {
		// Never present an unqualified healthy status or admit work while
		// a last pre-crash deadline might still allow a reused device number.
		time.Sleep(time.Duration(lifetime) + 100*time.Millisecond)
		notify(fmt.Sprintf("READY=1\nSTATUS=DEGRADED: %d quarantined", len(blocked)))
	} else {
		notify("READY=1\nSTATUS=Ready")
	}
}
