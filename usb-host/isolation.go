package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

func toolIsolation() error {
	if err := prerequisites(); err != nil {
		return err
	}
	if !attributeIs("/proc/sys/kernel/osrelease", "6.8.0-138-generic") {
		return errors.New("tool-isolation requires the verified 6.8.0-138-generic kernel")
	}
	// Recheck both mappings before printing even the section header.
	buses := vhciBuses()
	if buses == nil || !slices.Equal(buses, vhciBuses()) {
		return errors.New("could not verify both vhci_hcd.0 root hubs and their current USB bus nodes")
	}
	slices.Sort(buses)
	_, err := fmt.Printf("[Service]\nTemporaryFileSystem=/dev/bus/usb/%03d:ro /dev/bus/usb/%03d:ro\n", buses[0], buses[1])
	return err
}

func attributeIs(path, want string) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	data, err := os.ReadFile(path)
	return err == nil && string(data) == want+"\n"
}

// Only the two direct root hubs of the receiver's controller, in HS/SS order.
func vhciBuses() []int {
	resolves := func(path, want string) bool {
		target, err := filepath.EvalSymlinks(path)
		return err == nil && target == want
	}
	entries, err := os.ReadDir(vhci)
	if err != nil || !resolves(vhci+"driver", "/sys/bus/platform/drivers/vhci_hcd") {
		return nil
	}
	buses := make([]int, 2)
	for _, entry := range entries {
		number, ok := strings.CutPrefix(entry.Name(), "usb")
		// usbip_debug is a controller attribute, not another root hub.
		if !ok || (entry.Name() == "usbip_debug" && entry.Type().IsRegular()) {
			continue
		}
		bus, err := strconv.Atoi(number)
		if err != nil || bus < 1 || bus > 999 || strconv.Itoa(bus) != number || !entry.IsDir() {
			return nil
		}
		root := vhci + entry.Name()
		minor := (bus - 1) * 128
		dev := fmt.Sprintf("189:%d", minor)
		attr := func(key, value string) bool { return attributeIs(root+"/"+key, value) }
		if !resolves("/sys/bus/usb/devices/"+entry.Name(), root) || !resolves("/sys/dev/char/"+dev, root) ||
			!attr("busnum", number) || !attr("devpath", "0") || !attr("devnum", "1") || !attr("dev", dev) ||
			!attr("bDeviceClass", "09") || !attr("idVendor", "1d6b") ||
			!attr("product", "USB/IP Virtual Host Controller") || !attr("serial", filepath.Base(vhci)) {
			return nil
		}
		// Check the actual root node without opening it or inspecting any phones.
		dir := fmt.Sprintf("/dev/bus/usb/%03d", bus)
		var node unix.Stat_t
		if !resolves(dir, dir) || unix.Lstat(dir+"/001", &node) != nil ||
			node.Mode&unix.S_IFMT != unix.S_IFCHR || node.Rdev != unix.Mkdev(189, uint32(minor)) {
			return nil
		}
		switch {
		case buses[0] == 0 && attr("idProduct", "0002") && attr("speed", "480"):
			buses[0] = bus
		case buses[1] == 0 && attr("idProduct", "0003") && attr("speed", "5000"):
			buses[1] = bus
		default:
			return nil
		}
	}
	if buses[0] == 0 || buses[1] == 0 {
		return nil
	}
	return buses
}
