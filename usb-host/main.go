// Staff Device Bridge — one Linux host receiver per systemd manager.
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const version = "0.2.3-preview.1"
const help = `Usage: staff-device-usb check | tool-isolation | serve | --version
  check           Inspect local prerequisites; does not mount, connect or load modules.
  tool-isolation  Print a systemd snippet for admin review (dedicated VHCI buses only).
  serve           Only via staff-device-usb.service; STAFF_DEVICE_SERVER=host:port.
Preview: Linux amd64, systemd/cgroup v2, Docker default profiles.
Trust the upstream and use an isolated network. The USB stream reaches the kernel.`

var label = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func validAddress(address string) bool {
	h, p, err := net.SplitHostPort(address)
	if err != nil || h == "" || len(h) > 253 || h == "0.0.0.0" || address != net.JoinHostPort(h, p) {
		return false
	}
	port, e := strconv.ParseUint(p, 10, 16)
	if e != nil || port == 0 || p != strconv.Itoa(int(port)) {
		return false
	}
	if strings.Trim(h, ".0123456789") == "" {
		return net.ParseIP(h) != nil
	}
	for _, part := range strings.Split(h, ".") {
		if !label.MatchString(part) {
			return false
		}
	}
	return true
}

func prerequisites() error {
	if runtime.GOOS != "linux" || runtime.GOARCH != "amd64" {
		return errors.New("requires Linux amd64")
	}
	for _, path := range []string{"/run/systemd/notify", "/sys/fs/cgroup/cgroup.controllers", groups, vhci + "status", vhci + "attach"} {
		if _, e := os.Stat(path); e != nil {
			return fmt.Errorf("missing %s: check systemd, cgroup v2 and vhci_hcd", path)
		}
	}
	return nil
}

func execute(args []string) error {
	if len(args) == 0 || (len(args) == 1 && (args[0] == "--help" || args[0] == "-h")) {
		fmt.Println(help)
		return nil
	}
	if len(args) != 1 {
		return errors.New(help)
	}
	if args[0] == "--version" {
		fmt.Println(version)
		return nil
	}
	if args[0] == "tool-isolation" {
		return toolIsolation()
	}
	if args[0] != "serve" && args[0] != "check" {
		return errors.New(help)
	}
	server = os.Getenv("STAFF_DEVICE_SERVER")
	if (args[0] == "serve" || server != "") && !validAddress(server) {
		return errors.New("expected STAFF_DEVICE_SERVER=host:port (lowercase DNS name or IPv4)")
	}
	if args[0] == "serve" && (os.Geteuid() != 0 || os.Getenv("NOTIFY_SOCKET") != "/run/systemd/notify" || os.Getenv("RUNTIME_DIRECTORY") != local) {
		return errors.New("start through staff-device-usb.service as root")
	}
	if e := prerequisites(); e != nil {
		return e
	}
	if args[0] == "check" {
		fmt.Println("Host prerequisites found; each container, policy and USB interface is checked at admission.")
		return nil
	}
	group, e := os.ReadFile("/proc/self/cgroup")
	if e != nil || strings.TrimSpace(string(group)) != "0::/system.slice/"+svc {
		return errors.New("unexpected systemd service scope")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	unix.Umask(0177)
	session()
	defer manager.Close()
	ref := standard()
	known = raw(ref)
	ref.Close()
	takeOver()
	return run(ctx)
}

func main() {
	// Do not put paths originating in a container, signatures, or USB serials
	// in the journal. systemd keeps the cleanup handles across service failures.
	defer func() {
		if recover() != nil {
			fmt.Fprintln(os.Stderr, "USB startup or manager state could not be verified. Keep the cleanup inventory and inspect the service.")
			os.Exit(1)
		}
	}()
	if err := execute(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// Discovery requires an explicit opt-in from the real worker in a supported
// Docker scope. The short process name is a hint, never an access decision.
func discover(ctx context.Context, owners map[string]*owner, rejected map[string]time.Time, finished chan<- *owner) {
	dirs, e := os.ReadDir(groups)
	if e != nil {
		return
	}
	for unit, until := range rejected {
		if !time.Now().Before(until) {
			delete(rejected, unit)
		}
	}
	for _, d := range dirs {
		if ctx.Err() != nil || frozen.Load() {
			return
		}
		unit := d.Name()
		if !containerID.MatchString(unit) || blocked[unit] || owners[unit] != nil || time.Now().Before(rejected[unit]) {
			continue
		}
		ps, e := os.ReadFile(groups + "/" + unit + "/cgroup.procs")
		if e != nil {
			continue
		}
		for _, s := range strings.Fields(string(ps)) {
			pid, e := strconv.Atoi(s)
			if e != nil || pid <= 1 {
				continue
			}
			name, _ := os.ReadFile("/proc/" + s + "/comm")
			if !bytes.Equal(name, []byte("sd-usb-request\n")) {
				continue
			}
			if !reserve(len(ownerKeys)) {
				rejected[unit] = time.Now().Add(2 * time.Second)
				break
			}
			w, dirty := identify(pid, unit)
			if dirty {
				returned(len(ownerKeys) - w.saved)
				quarantine(unit)
				break
			}
			if w == nil {
				returned(len(ownerKeys))
				rejected[unit] = time.Now().Add(3 * time.Second)
				break
			}
			owners[unit] = w
			go func() { w.run(ctx); finished <- w }()
			break
		}
	}
}

func quarantine(unit string) {
	blocked[unit] = true
	notify(fmt.Sprintf("STATUS=DEGRADED: %d quarantined", len(blocked)))
}

func run(ctx context.Context) error {
	owners := map[string]*owner{}
	rejected := map[string]time.Time{}
	finished := make(chan *owner)
	tick := time.NewTicker(350 * time.Millisecond)
	defer tick.Stop()
	done := ctx.Done()
	var timeout <-chan time.Time
	for {
		select {
		case <-done:
			done = nil
			tick.Stop()
			timeout = time.After(18 * time.Second)
			notify("STOPPING=1\nSTATUS=Draining client connections and restoring device rules")
		case w := <-finished:
			delete(owners, w.unit)
			returned(len(ownerKeys) - w.saved)
			if w.dirty.Load() {
				quarantine(w.unit)
			}
		case <-tick.C:
			discover(ctx, owners, rejected, finished)
		case <-timeout:
			return errors.New("drain timed out; cleanup inventory retained")
		}
		if done == nil && len(owners) == 0 {
			if frozen.Load() || len(blocked) > 0 || size() != 0 {
				return errors.New("unresolved cleanup; do not discard the service state")
			}
			return nil
		}
	}
}
