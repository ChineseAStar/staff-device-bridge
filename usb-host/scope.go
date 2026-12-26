// Support the verified Noble kernel, strict scope and OCI default template only.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"slices"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	sd "github.com/coreos/go-systemd/v22/dbus"
	db "github.com/godbus/dbus/v5"
	"golang.org/x/sys/unix"
)

var manager *sd.Conn

const strictDigest = "461f9f5162fd804265faeed5f32ce7511058f334fef82b490ce17fc937ff1b98"

type allowed struct{ Path, Access string }

var original = []allowed{{"char-136", "rwm"}, {"/dev/char/10:200", "rwm"}, {"/dev/char/5:2", "rwm"}, {"/dev/char/5:1", "rwm"}, {"/dev/char/5:0", "rwm"}, {"/dev/char/1:9", "rwm"}, {"/dev/char/1:8", "rwm"}, {"/dev/char/1:7", "rwm"}, {"/dev/char/1:5", "rwm"}, {"/dev/char/1:3", "rwm"}, {"char-*", "m"}, {"block-*", "m"}}

func session() {
	var e error
	manager, e = sd.NewSystemdConnectionContext(context.Background())
	must(e)
}

func list(ms []uint32) []allowed {
	a := []allowed{}
	for _, m := range ms {
		a = append(a, allowed{fmt.Sprintf("/dev/char/189:%d", m), "rw"})
	}
	return append(a, original...)
}

func (w *owner) inspectScope() (reversed bool) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	for _, k := range []string{"ControlGroup", "DevicePolicy", "DeviceAllow"} {
		p, e := manager.GetUnitTypePropertyContext(ctx, w.unit, "Scope", k)
		must(e)
		switch k {
		case "ControlGroup":
			ensure(p.Value.Value() == "/system.slice/"+w.unit)
		case "DevicePolicy":
			ensure(p.Value.Value() == "strict")
		case "DeviceAllow":
			var a []allowed
			must(p.Value.Store(&a))
			ensure(slices.Equal(canonical(a), list(w.minors)))
			reversed = a[0] == original[len(original)-1]
		}
	}
	return reversed
}

// On the supported host a daemon reload reverses the whole list. Never sort or
// otherwise accept arbitrary permutations of the allow rules.
func canonical(rules []allowed) []allowed {
	if len(rules) >= len(original) && rules[0] == original[len(original)-1] {
		rules = slices.Clone(rules)
		slices.Reverse(rules)
	}
	return rules
}

// Derived offline by reversing the 12 recognized rule blocks of the pinned
// template and relocating their final jumps. No runtime learning.
const reversedDigest = "665b9402c4a2007d0ae688acfb99d76842f4963decb9e6d233602c898a2f71b1"

func validSystemd(raw []byte, minors []uint32) bool {
	n := len(minors)
	if n > 32 || len(raw) != 8*(59+7*n) {
		return false
	}
	skip := 7 * n
	without := func(pos int) []byte { return append(slices.Clone(raw[:8*pos]), raw[8*(pos+skip):]...) }
	start, last := 6, 51
	if fmt.Sprintf("%x", sha256.Sum256(without(start))) != strictDigest {
		start, last = 55, 2
		base := without(start)
		// The twelve branches now precede the USB fragments. Verify each
		// absolute destination before normalizing the local comparison copy.
		for _, at := range []int{10, 15, 19, 23, 27, 31, 35, 39, 43, 47, 51, 54} {
			off := base[8*at+2:]
			if int(binary.LittleEndian.Uint16(off)) != 56-at+skip {
				return false
			}
			binary.LittleEndian.PutUint16(off, uint16(56-at))
		}
		if fmt.Sprintf("%x", sha256.Sum256(base)) != reversedDigest {
			return false
		}
		minors = slices.Clone(minors)
		slices.Reverse(minors)
	}
	for i, m := range minors {
		pos := start + 7*i
		for k, v := range []struct {
			op, reg  byte
			off, imm uint32
		}{
			{0xbc, 0x31, 0, 0}, {0x54, 0x01, 0, 6}, {0x5d, 0x31, 4, 0}, {0x55, 0x02, 3, 2}, {0x55, 0x04, 2, 189}, {0x55, 0x05, 1, m}, {0x05, 0, uint32(last + 7*(n-1-i)), 0},
		} {
			b := raw[(pos+k)*8:]
			if b[0] != v.op || b[1] != v.reg || uint32(binary.LittleEndian.Uint16(b[2:])) != v.off || binary.LittleEndian.Uint32(b[4:]) != v.imm {
				return false
			}
		}
	}
	return true
}

func (w *owner) policy() *ebpf.Program {
	q, e := link.QueryPrograms(link.QueryOptions{Target: w.cg, Attach: ebpf.AttachCGroupDevice})
	must(e)
	ensure(len(q.Programs) == 2)
	var oci *ebpf.Program
	var verified bool
	defer func() {
		if !verified && oci != nil {
			oci.Close()
		}
	}()
	found := false
	for _, r := range q.Programs {
		p, e := ebpf.NewProgramFromID(r.ID)
		must(e)
		i, e := p.Info()
		if e != nil {
			p.Close()
			must(e)
		}
		if i.Name == "sd_devices" {
			defer p.Close()
			ensure(!found)
			ok := validSystemd(raw(p), w.minors)
			ensure(ok)
			found = true
		} else {
			if oci != nil {
				p.Close()
				ensure(false)
			}
			oci = p
		}
	}
	ensure(found && oci != nil)
	verified = true
	return oci
}

func (w *owner) change(ms []uint32, expected *ebpf.Program) {
	reversed := w.inspectScope()
	if len(ms) > len(w.minors) {
		ensure(w.matches())
	}
	d, e := unix.Open(groups+"/"+w.unit, flags, 0)
	must(e)
	defer unix.Close(d)
	ensure(same(stat(d), stat(w.cg)))
	before := w.policy()
	defer before.Close()
	ensure(id(before) == id(expected))
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	// systemd prepends the submitted entries. Preserve the exact order of
	// the verified base policy, including after a daemon reload, so removing
	// the last USB grant also restores the original sd_devices program tag.
	a := list(ms)
	if !reversed {
		slices.Reverse(a)
	}
	// One runtime-only systemd transaction, even on removal. No change to
	// DevicePolicy or any ancestor, no broad bus rule, no detached programs.
	ensure(!w.uncertain)
	w.uncertain = true
	must(manager.SetUnitPropertiesContext(ctx, w.unit, true, sd.Property{Name: "DeviceAllow", Value: db.MakeVariant([]allowed{})}, sd.Property{Name: "DeviceAllow", Value: db.MakeVariant(a)}))
	w.minors = ms
	w.inspectScope()
	after := w.policy()
	defer after.Close()
	ensure(id(after) == id(expected))
	w.uncertain = false
}

func (w *owner) subtract(m uint32) ([]uint32, bool) {
	i := slices.Index(w.minors, m)
	if i < 0 {
		return nil, false
	}
	return slices.Delete(slices.Clone(w.minors), i, i+1), true
}
