// One host-local inventory, never per-container
// manifests, credentials, USB sessions or authority to (re)create any grant.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/cilium/ebpf"
	"golang.org/x/sys/unix"
)

const local = "/run/staff-device-usb"
const record = local + "/inventory"

var stagePattern = regexp.MustCompile(`^\.staff-device-usb\.[a-f0-9]{24}$`)

type stamp struct {
	Stage          string `json:",omitempty"`
	Pending        string `json:",omitempty"`
	Dev, Ino, Rdev uint64
	Kind           uint32
	Program        ebpf.ProgramID
}

var ledger map[string]stamp     // under fdLock after startup
var blocked = map[string]bool{} // only used by the main event loop

// Match pinned objects, not just names or a count. The two programs are
// anonymous inodes; compare their kernel IDs rather than fstat alone.
func describe(name string, fd int) stamp {
	_, key, _ := strings.Cut(name, "+")
	if key == "base" || key == "live" {
		cp, e := unix.FcntlInt(uintptr(fd), unix.F_DUPFD_CLOEXEC, 3)
		must(e)
		prog, e := ebpf.NewProgramFromFD(cp)
		must(e)
		defer prog.Close()
		return stamp{Program: id(prog)}
	}
	s := stat(fd)
	return stamp{Dev: s.Dev, Ino: s.Ino, Rdev: s.Rdev, Kind: s.Mode & unix.S_IFMT}
}

func matchesRecord(name string, fd int) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	want, found := ledger[name]
	want.Stage, want.Pending = "", ""
	return found && want == describe(name, fd)
}

func readLedger() {
	var dir unix.Stat_t
	must(unix.Lstat(local, &dir))
	ensure(dir.Mode == unix.S_IFDIR|0700 && dir.Uid == 0)
	ledger = map[string]stamp{}
	var meta unix.Stat_t
	e := unix.Lstat(record, &meta)
	if errors.Is(e, unix.ENOENT) {
		return
	}
	must(e)
	ensure(meta.Mode == unix.S_IFREG|0600 && meta.Size <= 1<<20 && meta.Uid == 0 && meta.Nlink == 1)
	data := get(record)
	must(json.Unmarshal(data, &ledger))
	// Only our own canonical encoding; duplicate or unknown fields must not
	// be silently lost on the next save.
	encoded, err := json.Marshal(ledger)
	ensure(err == nil && ledger != nil && bytes.Equal(encoded, data))
	for name, s := range ledger {
		unit, key, valid := strings.Cut(name, "+")
		_, pin := parsePin(key)
		ensure(valid && containerID.MatchString(unit) && (pin || slices.Contains(ownerKeys, key)))
		ensure(s.Stage == "" || stagePattern.MatchString(s.Stage))
		ensure(s.Pending == "" || s.Pending == "add" || s.Pending == "remove")
	}
}

// /run is private to one host boot. Close+rename makes each new index
// visible atomically across process exits. No claim about power loss.
func saveLedger() {
	data, e := json.Marshal(ledger)
	must(e)
	f, e := os.CreateTemp(local, ".usb-inventory-")
	must(e)
	tmp := f.Name()
	defer os.Remove(tmp)
	_, e = f.Write(data)
	closed := f.Close()
	must(e)
	must(closed)
	must(os.Rename(tmp, record))
}

func checkedCleanup(unit string, f map[string]int) (ok bool) {
	defer func() {
		if recover() != nil {
			fmt.Println("STORE CLEANUP-UNCERTAIN")
			ok = false
		}
	}()
	recovered(unit, f)
	return true
}

// An unacknowledged addition has not been published. Removal is journaled
// only after revocation and cleanup. Either may be absent after another crash;
// never infer this for a committed handle or use a path in place of a lost FD.
func settlePending(sets map[string]map[string]int) bool {
	changed := false
	for name, s := range ledger {
		unit, key, _ := strings.Cut(name, "+")
		if s.Pending == "" || blocked[unit] {
			continue
		}
		if sets[unit][key] < 3 {
			delete(ledger, name)
		} else {
			s.Pending = ""
			ledger[name] = s
		}
		changed = true
	}
	return changed
}

func reconcileStore(n int) {
	readLedger()
	sets := map[string]map[string]int{}
	var units []string
	add := func(unit string) {
		if sets[unit] == nil {
			sets[unit] = map[string]int{}
			units = append(units, unit)
		}
	}
	for name := range ledger {
		unit, _, _ := strings.Cut(name, "+")
		add(unit)
	}
	if n > 0 {
		names := strings.Split(os.Getenv("LISTEN_FDNAMES"), ":")
		ensure(len(names) == n)
		for i, name := range names {
			fd := 3 + i
			unix.CloseOnExec(fd)
			unit, key, ok := strings.Cut(name, "+")
			ensure(ok && containerID.MatchString(unit))
			add(unit)
			if sets[unit][key] != 0 {
				blocked[unit] = true
				unix.Close(fd)
				continue
			}
			sets[unit][key] = fd
			if !matchesRecord(name, fd) {
				blocked[unit] = true
			}
		}
	}
	if settlePending(sets) {
		saveLedger()
	}
	for name := range ledger {
		unit, key, _ := strings.Cut(name, "+")
		if sets[unit][key] < 3 {
			if !blocked[unit] && witness(unit, key, sets[unit]) {
				fmt.Println("STORE SURVIVING-PIN")
				continue
			}
			blocked[unit] = true
		}
	}
	if len(blocked) > 0 {
		fmt.Println("STORE GAP", len(blocked), len(ledger), n)
	}
	// Validate all sets first. Retain manager-side handles of a quarantined
	// owner for diagnosis, count them against the real remaining capacity.
	sort.Strings(units)
	for _, unit := range units {
		if blocked[unit] {
			for _, fd := range sets[unit] {
				unix.Close(fd)
			}
			continue
		}
		if len(sets[unit]) != 0 && !checkedCleanup(unit, sets[unit]) {
			blocked[unit] = true
		}
	}
	ensure(expected == size())
	fmt.Println("STORE REMAINING", expected)
}
