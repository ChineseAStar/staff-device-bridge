package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/asm"
	"golang.org/x/sys/unix"
)

const endpoint = ".staff-device-usb"
const flags = unix.O_DIRECTORY | unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW

var known []byte

func id(p *ebpf.Program) ebpf.ProgramID {
	info, e := p.Info()
	must(e)
	v, ok := info.ID()
	ensure(ok)
	return v
}

func devdir(parent int, name string, create bool) int {
	created := false
	if create {
		e := unix.Mkdirat(parent, name, 0755)
		if e != unix.EEXIST {
			must(e)
			created = true
		}
	}
	how := &unix.OpenHow{Flags: flags, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS}
	if create {
		how.Resolve |= unix.RESOLVE_NO_XDEV
	}
	fd, e := unix.Openat2(parent, name, how)
	must(e)
	owned := false
	defer func() {
		if !owned {
			unix.Close(fd)
		}
	}()
	s := stat(fd)
	ensure(s.Uid == 0 && s.Mode&0022 == 0)
	if created {
		must(unix.Fchmod(fd, 0755))
	}
	owned = true
	return fd
}

func stat(fd int) unix.Stat_t { var s unix.Stat_t; must(unix.Fstat(fd, &s)); return s }

func sub(fd int, name string) unix.Stat_t {
	var s unix.Stat_t
	must(unix.Fstatat(fd, name, &s, unix.AT_SYMLINK_NOFOLLOW))
	return s
}

func same(a, b unix.Stat_t) bool { return a.Ino == b.Ino && a.Dev == b.Dev }

func current(fd int) bool {
	fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	for {
		n, e := unix.Poll(fds, 0)
		if e == unix.EINTR {
			continue
		}
		return n == 0 && e == nil
	}
}

func now() uint64 {
	var t unix.Timespec
	must(unix.ClockGettime(unix.CLOCK_BOOTTIME, &t))
	return uint64(t.Nano())
}

const lifetime = uint64(2 * time.Second)

// A short kernel-enforced deadline per local VHCI minor. Non-USB accesses
// retain the exact recognized OCI default policy and all ancestor policies.
func rules(base *ebpf.Program, m *ebpf.Map) *ebpf.Program {
	insn := asm.Instructions{
		asm.LoadMem(asm.R2, asm.R1, 4, asm.Word), asm.JNE.Imm(asm.R2, 189, "default"),
		asm.LoadMem(asm.R2, asm.R1, 0, asm.Word), asm.Mov.Reg32(asm.R3, asm.R2), asm.And.Imm32(asm.R3, 65535), asm.JNE.Imm(asm.R3, unix.BPF_DEVCG_DEV_CHAR, "default"),
		asm.RSh.Imm32(asm.R2, 16), asm.And.Imm32(asm.R2, int32(0xfff9)), asm.JNE.Imm(asm.R2, 0, "default"),
		asm.LoadMem(asm.R2, asm.R1, 8, asm.Word), asm.StoreMem(asm.RFP, -4, asm.R2, asm.Word),
		asm.Mov.Reg(asm.R2, asm.RFP), asm.Add.Imm(asm.R2, -4), asm.LoadMapPtr(asm.R1, m.FD()), asm.FnMapLookupElem.Call(),
		asm.JEq.Imm(asm.R0, 0, "deny"), asm.LoadMem(asm.R6, asm.R0, 0, asm.DWord), asm.FnKtimeGetBootNs.Call(), asm.JGE.Reg(asm.R0, asm.R6, "deny"),
		asm.Mov.Imm32(asm.R0, 1), asm.Return(), asm.Mov.Imm32(asm.R0, 0).WithSymbol("deny"), asm.Return(),
	}
	info, e := base.Info()
	must(e)
	standard, e := info.Instructions()
	must(e)
	standard[0] = standard[0].WithSymbol("default")
	insn = append(insn, standard...)
	p, e := ebpf.NewProgram(&ebpf.ProgramSpec{Name: "staff_usb", License: "GPL", Type: ebpf.CGroupDevice, Instructions: insn})
	must(e)
	return p
}

func swap(dir int, from, to *ebpf.Program) {
	// Only allow atomic update against the exact current policy FD. No detach fallback.
	attr := [5]uint32{uint32(dir), uint32(to.FD()), unix.BPF_CGROUP_DEVICE, unix.BPF_F_ALLOW_MULTI | unix.BPF_F_REPLACE, uint32(from.FD())}
	_, _, errno := unix.Syscall(unix.SYS_BPF, unix.BPF_PROG_ATTACH, uintptr(unsafe.Pointer(&attr[0])), unsafe.Sizeof(attr))
	runtime.KeepAlive(to)
	runtime.KeepAlive(from)
	if errno != 0 {
		panic(errno.Error())
	}
}

type owner struct {
	saved               int
	mu                  sync.Mutex
	pid, pidfd, dev, cg int
	uid                 uint32
	unit                string
	minors              []uint32
	prefix, group       string
	base, live          *ebpf.Program
	deadlines           *ebpf.Map
	count               int
	listener            *net.UnixListener
	slot                unix.Stat_t
	dirty               atomic.Bool
	stop                context.CancelFunc
	control             atomic.Pointer[lease]
	socketName          string
	uncertain           bool // a runtime DeviceAllow transaction has no verified outcome
}

func (w *owner) matches() bool {
	if !current(w.pidfd) {
		return false
	}
	text, e := os.ReadFile(w.prefix + "cgroup")
	return e == nil && strings.TrimSpace(string(text)) == w.group && current(w.pidfd)
}

func (w *owner) checkPeer(s *net.UnixConn) bool {
	conn, e := s.SyscallConn()
	if e != nil {
		return false
	}
	var good bool
	e = conn.Control(func(fd uintptr) {
		u, e := unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
		if e != nil || int(u.Pid) != w.pid || u.Uid != w.uid || u.Gid != w.uid {
			return
		}
		p, e := unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PEERPIDFD)
		if e != nil {
			return
		}
		defer unix.Close(p)
		good = current(p) && w.matches()
	})
	return good && e == nil
}

func (w *owner) validate() {
	ensure(w.matches())
	r, e := unix.Open(w.prefix+"root", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	must(e)
	defer unix.Close(r)
	d := devdir(r, "dev", false)
	defer unix.Close(d)
	sock := sub(d, endpoint)
	ensure(same(stat(d), stat(w.dev)) && same(sock, w.slot) && sock.Nlink == 1 && sock.Uid == w.uid && sock.Mode == unix.S_IFSOCK|0600)
	prog := w.policy()
	defer prog.Close()
	want := w.base
	if w.count != 0 {
		want = w.live
	}
	ensure(id(prog) == id(want))
}

func identify(pid int, unit string) (result *owner, dirty bool) {
	w := &owner{pid: pid, pidfd: -1, dev: -1, cg: -1, prefix: fmt.Sprintf("/proc/%d/", pid)}
	// Discovery also sees processes exiting and unsupported container profiles.
	// No device permissions have been granted in this phase.
	defer func() {
		if recover() != nil {
			w.cleanup()
			fmt.Println("USB request rejected: check process, private /dev, device policy and service capacity")
			if w.dirty.Load() {
				result, dirty = w, true
			}
		}
	}()
	var e error
	w.pidfd, e = unix.PidfdOpen(pid, 0)
	must(e)
	ensure(w.pidfd >= 0)
	w.group = strings.TrimSpace(string(get(w.prefix + "cgroup")))
	cid := strings.TrimPrefix(w.group, "0::/system.slice/")
	ensure(containerID.MatchString(cid) && cid == unit)
	ensure(strings.TrimSpace(string(get(w.prefix+"comm"))) == "sd-usb-request")
	st := string(get(w.prefix + "status"))
	for _, candidate := range []uint32{1000, 0} {
		if strings.Contains(st, fmt.Sprintf("\nUid:\t%[1]d\t%[1]d\t%[1]d\t%[1]d\n", candidate)) {
			w.uid = candidate
			break
		}
	}
	verify := func(key, value string) { ensure(strings.Contains(st, "\n"+key+":\t"+value+"\n")) }
	for _, k := range []string{"Uid", "Gid"} {
		verify(k, fmt.Sprintf("%[1]d\t%[1]d\t%[1]d\t%[1]d", w.uid))
	}
	verify("Seccomp", "2")
	verify("CapAmb", "0000000000000000")
	verify("CapInh", "0000000000000000")
	caps := "0000000000000000"
	if w.uid == 0 {
		caps = "00000000a80425fb"
	} else {
		verify("NoNewPrivs", "1")
	}
	for _, k := range []string{"CapEff", "CapBnd", "CapPrm"} {
		verify(k, caps)
	}
	for _, nm := range []string{"mnt", "pid", "user"} {
		mine, e := os.Stat("/proc/self/ns/" + nm)
		must(e)
		theirs, e := os.Stat(w.prefix + "ns/" + nm)
		must(e)
		ensure(os.SameFile(mine, theirs) == (nm == "user"))
	}
	r, e := unix.Open(w.prefix+"root", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	must(e)
	defer unix.Close(r)
	w.dev = devdir(r, "dev", false)
	d, e := unix.Open("/dev", flags, 0)
	must(e)
	defer unix.Close(d)
	ensure(stat(w.dev).Dev != stat(d).Dev)
	var fs unix.Statfs_t
	must(unix.Fstatfs(w.dev, &fs))
	ensure(fs.Type == unix.TMPFS_MAGIC && fs.Flags&unix.ST_NODEV == 0)
	private := 0
	for _, line := range strings.Split(string(get(w.prefix+"mountinfo")), "\n") {
		a := strings.Fields(line)
		if len(a) < 5 || a[4] != "/dev" {
			continue
		}
		ensure(len(a) == 10 && a[3] == "/" && a[5] == "rw,nosuid" && a[6] == "-" && a[7] == "tmpfs" && a[8] == "tmpfs" && a[2] == fmt.Sprintf("%d:%d", unix.Major(stat(w.dev).Dev), unix.Minor(stat(w.dev).Dev)))
		private++
	}
	ensure(private == 1)
	w.cg, e = unix.Open(groups+"/"+cid, flags, 0)
	must(e)
	w.unit = cid
	w.inspectScope()
	w.base = w.policy()
	ensure(bytes.Equal(raw(w.base), known))
	ensure(w.matches())
	w.deadlines, e = ebpf.NewMap(&ebpf.MapSpec{Name: "staff_expiry", Type: ebpf.Hash, MaxEntries: 32, KeySize: 4, ValueSize: 8})
	must(e)
	w.live = rules(w.base, w.deadlines)
	w.socketName = stagingName()
	path := "/proc/self/fd/" + strconv.Itoa(w.dev) + "/" + w.socketName
	w.listener, e = net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	must(e)
	w.listener.SetUnlinkOnClose(false)
	w.slot = sub(w.dev, w.socketName)
	ensure(w.slot.Mode&unix.S_IFMT == unix.S_IFSOCK)
	// A local client connects with the same UID. No group or peer access.
	ensure(w.slot.Mode&0777 == 0600 && w.slot.Nlink == 1)
	w.keepOwner()
	w.publish(w.socketName, w.dev, endpoint, w.slot)
	w.socketName = endpoint
	w.validate()
	fmt.Println("USB client admitted, uid", w.uid)
	return w, false
}

// Stage on the same private tmpfs. A crash before the first pin cannot
// leave a stale public endpoint or device path blocking the next generation.
func stagingName() string {
	var b [12]byte
	_, e := rand.Read(b[:])
	must(e)
	return fmt.Sprintf("%s.%x", endpoint, b)
}

// Only publish after systemd has acknowledged every required reference.
func (w *owner) publish(name string, dir int, dest string, want unix.Stat_t) {
	parent := w.dev
	fd, e := unix.Openat2(parent, name, &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC | unix.O_NOFOLLOW, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV})
	must(e)
	defer unix.Close(fd)
	s := stat(fd)
	ensure(same(s, want) && s.Uid == 0 && s.Nlink == 1 && s.Dev == stat(w.dev).Dev)
	if w.uid != 0 {
		must(unix.Fchownat(fd, "", int(w.uid), int(w.uid), unix.AT_EMPTY_PATH))
	}
	ensure(same(s, sub(parent, name)) && stat(fd).Uid == w.uid && stat(fd).Nlink == 1)
	must(unix.Renameat2(parent, name, dir, dest, unix.RENAME_NOREPLACE))
}

// Only remove the object created by this generation. An error is not proof
// that a name is absent; retain recovery handles if we cannot confirm it.
func removeSame(dir int, name string, expected unix.Stat_t) bool {
	var s unix.Stat_t
	e := unix.Fstatat(dir, name, &s, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(e, unix.ENOENT) {
		// Only recovery can prove the original pinned inode was unlinked.
		return expected.Nlink == 0
	}
	if e != nil || !same(s, expected) || s.Nlink != 1 || s.Mode&unix.S_IFMT != expected.Mode&unix.S_IFMT {
		return false
	}
	// Hold the inode through unlink and confirm it actually lost its last
	// link. A renamed node must not silently release the recovery handles.
	fd, e := unix.Openat(dir, name, unix.O_PATH|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if e != nil {
		return false
	}
	defer unix.Close(fd)
	var pinned unix.Stat_t
	if unix.Fstat(fd, &pinned) != nil || !same(s, pinned) || unix.Unlinkat(dir, name, 0) != nil {
		return false
	}
	return unix.Fstat(fd, &pinned) == nil && pinned.Nlink == 0
}

func (w *owner) cleanup() {
	defer w.contain()
	if w.base != nil {
		defer w.base.Close()
	}
	if w.live != nil {
		defer w.live.Close()
	}
	if w.deadlines != nil {
		defer w.deadlines.Close()
	}
	for _, fd := range []int{w.pidfd, w.cg, w.dev} {
		if fd >= 0 {
			defer unix.Close(fd)
		}
	}
	if w.listener != nil {
		w.listener.Close()
		ensure(removeSame(w.dev, w.socketName, w.slot))
	}
	// Incomplete rollbacks require the original policy, device directory and
	// node references on restart. Do not discard them even on a clean stop.
	if !w.dirty.Load() {
		w.releaseOwner()
	}
}

// A pinned removed cgroup no longer exposes cgroup.events. Never apply an
// operation to a replacement scope even if its path is identical.
func (w *owner) gone() bool {
	var meta unix.Stat_t
	if unix.Fstatat(w.cg, "cgroup.events", &meta, unix.AT_SYMLINK_NOFOLLOW) != unix.ENOENT {
		return false
	}
	err := unix.Lstat(groups+"/"+w.unit, &meta)
	return err == unix.ENOENT || (err == nil && !same(meta, stat(w.cg)))
}

func (w *owner) rollback(fn func()) {
	if !w.gone() {
		// The scope can also disappear between verification and the D-Bus reply.
		defer func() {
			if err := recover(); err != nil {
				for i := 0; i < 25; i++ {
					if w.gone() {
						return
					}
					time.Sleep(10 * time.Millisecond)
				}
				panic(err)
			}
		}()
		fn()
		return
	}
}

type node struct {
	saved  int
	active bool
	parent int
	file   string
	st     unix.Stat_t
	minor  uint32
	dev    *phone
	w      *owner
}

func (n *node) grant(ctx context.Context, ctrl *lease, d *phone) bool {
	w := n.w
	w.mu.Lock()
	defer w.mu.Unlock()
	// Mark a failed transaction dirty before another grant can acquire mu.
	defer w.contain()
	if !w.active(ctx, ctrl) || !d.same() || slices.Contains(w.minors, uint32(d.minor)) {
		return false
	}
	w.validate()
	b := devdir(w.dev, "bus", true)
	defer unix.Close(b)
	u := devdir(b, "usb", true)
	defer unix.Close(u)
	stage := stagingName()
	n.parent = devdir(u, fmt.Sprintf("%03d", d.bus), true)
	n.file, n.minor, n.dev = fmt.Sprintf("%03d", d.num), uint32(d.minor), d
	// Cleanup responsibility begins before the first state change. No
	// uncertain policy commit may release its recovery pins.
	var created, published, committed bool
	defer func() {
		if committed {
			return
		}
		defer unix.Close(n.parent)
		if published {
			w.undo(n)
		} else if created {
			ensure(removeSame(w.dev, stage, n.st))
		}
		n.forget()
	}()
	if err := unix.Mknodat(w.dev, stage, unix.S_IFCHR|0600, int(unix.Mkdev(189, n.minor))); err != nil {
		fmt.Println("USB node unavailable; no grant")
		return false
	}
	n.st = sub(w.dev, stage)
	ensure(n.st.Rdev == d.source.Rdev && n.st.Mode&unix.S_IFMT == unix.S_IFCHR && n.st.Nlink == 1 && n.st.Uid == 0)
	created = true
	keys := pinKeys(n.minor)
	for _, k := range keys {
		if !w.keepFile(k, stage, n.st) {
			return false
		}
		n.saved++
	}
	if !w.active(ctx, ctrl) || !d.same() {
		return false
	}
	w.publish(stage, n.parent, n.file, n.st)
	published = true
	ensure(n.present())
	if w.count == 0 {
		w.change([]uint32{n.minor}, w.base)
		swap(w.cg, w.base, w.live)
	} else {
		w.change(append([]uint32{n.minor}, w.minors...), w.live)
	}
	if !w.active(ctx, ctrl) || !d.same() {
		return false
	}
	ensure(n.present())
	must(w.deadlines.Update(n.minor, now()+lifetime, ebpf.UpdateNoExist))
	n.active = true
	w.count++
	w.validate()
	if !w.active(ctx, ctrl) {
		return false
	}
	committed = true
	fmt.Printf("USB mounted 189:%d\n", n.minor)
	return true
}

func (n *node) present() bool {
	s := sub(n.parent, n.file)
	return same(n.st, s) && s.Nlink == 1 && s.Uid == n.w.uid && s.Mode == unix.S_IFCHR|0600
}

func (n *node) forget() {
	keys := pinKeys(n.minor)
	for n.saved > 0 {
		n.w.forget(keys[n.saved-1])
		n.saved--
	}
}

func (n *node) refresh(ctx context.Context, ctrl *lease) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	w := n.w
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.active(ctx, ctrl) {
		return false
	}
	w.validate()
	if !n.dev.same() || !n.present() || !w.active(ctx, ctrl) {
		return false
	}
	must(w.deadlines.Update(n.minor, now()+lifetime, ebpf.UpdateExist))
	return true
}

// Undo both a successful mount and a cancelled commit. If a policy change
// failed part-way, verify the actual state first; an unrecognized state is
// left for the per-container recovery path, never overwritten.
func (w *owner) undo(n *node) {
	if n.active {
		must(w.deadlines.Delete(n.minor))
		var prev uint64
		ensure(errors.Is(w.deadlines.Lookup(n.minor, &prev), ebpf.ErrKeyNotExist))
		w.count--
	}
	w.rollback(func() {
		// A timed-out D-Bus call might still take effect. Never release its
		// evidence based on a read racing that call, or stack another write.
		ensure(!w.uncertain)
		current := w.policy()
		defer current.Close()
		live := id(current) == id(w.live)
		ensure(live || (w.count == 0 && id(current) == id(w.base)))
		if next, found := w.subtract(n.minor); found {
			w.change(next, current)
		} else {
			// No confirmed DeviceAllow addition. Only a fully verified original
			// scope can be considered clean after an interrupted transaction.
			ensure(!n.active)
			w.inspectScope()
		}
		if w.count == 0 && live {
			swap(w.cg, w.live, w.base)
			p := w.policy()
			defer p.Close()
			ensure(id(p) == id(w.base))
		}
	})
	ensure(removeSame(n.parent, n.file, n.st))
}

func (n *node) remove() {
	defer unix.Close(n.parent)
	w := n.w
	w.mu.Lock()
	defer w.mu.Unlock()
	defer w.contain()
	w.undo(n)
	n.forget()
	fmt.Printf("USB released 189:%d\n", n.minor)
}
