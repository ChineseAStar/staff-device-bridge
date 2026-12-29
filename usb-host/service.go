package main

import (
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"regexp"
	"strings"
	"sync"
	"time"
)

var server string

const mixedControl = "mixed:control:1"

// A one-shot Android operation, never a USB/IP stream or a host request.
var webChannel = regexp.MustCompile(`^usb-web:[0-9a-f-]{36}:[0-9a-f]{32}$`)
var sharedChannel = regexp.MustCompile(`^(adb:[0-9a-f]{32}|fastboot:[0-9a-f-]{36})$`)
var channel = regexp.MustCompile(`^usb:([0-9a-f-]{36}):(adb|fastboot):([0-7][a-f0-9]{7})$`)
var serialText = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,126}$`)
var nonce = regexp.MustCompile(`^[a-f0-9]{64}$`)

type hello struct {
	V         int    `json:"v"`
	Name      string `json:"name"`
	Key       string `json:"key"`
	Signature string `json:"signature"`
	Device    string `json:"device"`
}
type offer struct {
	V         int    `json:"v"`
	Challenge string `json:"challenge"`
	Address   string `json:"address,omitempty"`
}
type target struct {
	ID     string `json:"id"`
	Mode   string `json:"mode"`
	Serial string `json:"serial"`
}

func header(conn net.Conn, v any) bool {
	var b [8193]byte
	for i := 0; i < len(b); i++ {
		if _, e := io.ReadFull(conn, b[i:i+1]); e != nil {
			return false
		}
		if b[i] == '\n' {
			return json.Unmarshal(b[:i], v) == nil
		}
	}
	return false
}

func verify(h hello, q string) bool {
	if h.V != 2 || !nonce.MatchString(q) || !serialText.MatchString(h.Name) || !(h.Device == "usb:control" || h.Device == mixedControl || channel.MatchString(h.Device) || sharedChannel.MatchString(h.Device) || webChannel.MatchString(h.Device)) {
		return false
	}
	raw, e := base64.StdEncoding.Strict().DecodeString(h.Key)
	if e != nil || len(raw) != 44 || base64.StdEncoding.EncodeToString(raw) != h.Key || len(h.Name) > 64 {
		return false
	}
	key, e := x509.ParsePKIXPublicKey(raw)
	if e != nil {
		return false
	}
	pub, ok := key.(ed25519.PublicKey)
	if !ok {
		return false
	}
	sig, e := base64.StdEncoding.DecodeString(h.Signature)
	if e != nil {
		return false
	}
	proof, e := json.Marshal([]any{"staff-device", 2, q, h.Key, h.Name, h.Device, nil})
	return e == nil && ed25519.Verify(pub, proof, sig)
}

// A connection is authorized by its particular control session, not just by
// its signing key. Replacement of a lease also cancels pending imports.
type lease struct {
	context.Context
	key   string
	mixed bool
}

func (w *owner) active(ctx context.Context, ctrl *lease) bool {
	return ctx.Err() == nil && ctrl != nil && ctrl == w.control.Load() && ctrl.Err() == nil && !w.dirty.Load() && !frozen.Load()
}

func relay(ctx context.Context, a, b net.Conn) {
	end := func() { a.Close(); b.Close() }
	stop := context.AfterFunc(ctx, end)
	defer stop()
	done := make(chan struct{})
	go func() { defer close(done); io.Copy(a, b); end() }()
	io.Copy(b, a)
	end()
	<-done
}

// A short shell can finish before adb writes its shell_v2 close-stdin frame.
// A full Unix close then gives the Client EPIPE, discarding unread stdout and
// the exit status. Signal EOF in one direction and let the Client finish reading.
// serve still closes both sockets immediately on cancellation or lease loss.
func relayShared(c *net.UnixConn, r net.Conn) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		io.Copy(c, r)
		c.CloseWrite()
		c.SetReadDeadline(time.Now().Add(time.Second))
		r.Close()
	}()
	_, err := io.Copy(r, c)
	until := time.Now().Add(time.Second)
	c.SetWriteDeadline(until)
	if err == nil {
		r.Close() // Client left, e.g. an interactive shell was cancelled.
	} else {
		// A failed upstream write need not mean its reply has been read.
		r.SetReadDeadline(until)
	}
	<-done
	if err != nil {
		// Consume late input locally, never send it to another connection.
		io.CopyN(io.Discard, c, 64<<10)
	}
}

func (w *owner) relayControl(ctx context.Context, c, r net.Conn, h hello) {
	ctl, cancel := context.WithCancel(ctx)
	defer cancel()
	ctrl := &lease{Context: ctl, key: h.Key, mixed: h.Device == mixedControl}
	if ctx.Err() != nil || w.dirty.Load() || frozen.Load() || !w.control.CompareAndSwap(nil, ctrl) {
		return
	}
	defer func() { cancel(); w.control.CompareAndSwap(ctrl, nil) }()
	if json.NewEncoder(r).Encode(h) != nil {
		return
	}
	r.SetDeadline(time.Time{})
	c.SetDeadline(time.Time{})
	relay(ctl, c, r)
}

// After the signed handshake only a mixed lease may relay a shared channel.
// Only the administrator-configured Server speaks USB/IP
// to VHCI, and the client cannot specify a host path or an upstream address.
func (w *owner) serve(parent context.Context, c *net.UnixConn, ctrl *lease, regular, web chan struct{}) {
	defer w.contain()
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	defer c.Close()
	stopClient := context.AfterFunc(ctx, func() { c.Close() })
	defer stopClient()
	if !w.checkPeer(c) {
		return
	}
	dialer := net.Dialer{Timeout: 2 * time.Second}
	r, e := dialer.DialContext(ctx, "tcp4", server)
	if e != nil {
		return
	}
	defer r.Close()
	stopServer := context.AfterFunc(ctx, func() { r.Close() })
	defer stopServer()
	until := time.Now().Add(7 * time.Second)
	c.SetDeadline(until)
	r.SetDeadline(until)
	var q offer
	var h hello
	if !header(r, &q) || q.V != 2 || !nonce.MatchString(q.Challenge) {
		return
	}
	q.Address = server
	if json.NewEncoder(c).Encode(q) != nil || !header(c, &h) || !verify(h, q.Challenge) {
		return
	}
	// Classify only signed requests. Never queue behind a full class or
	// evict an existing connection to admit a new one.
	isWeb := webChannel.MatchString(h.Device)
	slots := regular
	if isWeb {
		slots = web
	}
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	default:
		return
	}
	if h.Device == "usb:control" || h.Device == mixedControl {
		if ctrl == nil {
			w.relayControl(ctx, c, r, h)
		}
		return
	}
	if !w.active(ctx, ctrl) || ctrl.key != h.Key {
		return
	}
	stopControl := context.AfterFunc(ctrl, cancel)
	defer stopControl()
	c.SetDeadline(time.Time{})
	if isWeb {
		// The control lease pins both endpoints. Server consumes a single
		// invitation; the container, not this privileged broker, runs the SDK.
		if json.NewEncoder(r).Encode(h) == nil && w.active(ctx, ctrl) {
			r.SetDeadline(time.Time{})
			relay(ctx, c, r)
		}
		return
	}
	if sharedChannel.MatchString(h.Device) {
		// No VHCI, pins or host ADB access. The Server still checks the
		// current assignment and protocol policy for every stream.
		if ctrl.mixed && json.NewEncoder(r).Encode(h) == nil && w.active(ctx, ctrl) {
			r.SetDeadline(time.Time{})
			relayShared(c, r)
		}
		return
	}
	if !reserve(pins) {
		return
	}
	n := &node{w: w}
	defer func() { returned(pins - n.saved) }()
	// A data socket is a one-way acknowledgement, not a USB data source.
	// Observe its close even while the Server is preparing the interface.
	go func() { var b [1]byte; c.Read(b[:]); cancel() }()
	m := channel.FindStringSubmatch(h.Device)
	if len(m) != 4 || strings.HasPrefix(m[3], "00") || !w.active(ctx, ctrl) || json.NewEncoder(r).Encode(h) != nil {
		return
	}
	r.SetDeadline(time.Now().Add(25 * time.Second))
	var t target
	if !header(r, &t) || t.ID != m[1] || t.Mode != m[2] || !serialText.MatchString(t.Serial) || !negotiate(r, m[3]) {
		return
	}
	if !stillRoom() || !w.checkPeer(c) || !w.active(ctx, ctrl) {
		return
	}
	r.SetDeadline(time.Time{})
	local, port := attach(m[3])
	if local == nil {
		return
	}
	defer local.Close()
	go func() { relay(ctx, local, r); cancel() }()
	d := enumerate(port, m[3], t.Mode, t.Serial, ctx.Done())
	if d == nil || !w.checkPeer(c) || !stillRoom() {
		return
	}
	if !n.grant(ctx, ctrl, d) {
		return
	}
	defer n.remove()
	// Only the local broker can attest the path of this enumerated, granted
	// node. Do not pass through any path or capability from the upstream.
	ack := struct {
		target
		USBPath string `json:"usbPath"`
		USBWeb  int    `json:"usbWeb"`
	}{t, strings.Fields(d.status)[6], 1}
	if !w.active(ctx, ctrl) || json.NewEncoder(c).Encode(ack) != nil {
		return
	}
	beat := time.NewTicker(300 * time.Millisecond)
	defer beat.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-beat.C:
			if !n.refresh(ctx, ctrl) {
				return
			}
		}
	}
}

// Contain a failed invariant at its owner boundary. Never make assumptions
// about a partially committed runtime policy or reuse the affected scope.
func (w *owner) contain() {
	if recover() != nil {
		if !w.dirty.Swap(true) {
			fmt.Println("USB client quarantined: recovery state retained")
		}
		if w.stop != nil {
			w.stop()
		}
	}
}

func (w *owner) run(parent context.Context) {
	ctx, stop := context.WithCancel(parent)
	w.stop = stop
	defer w.cleanup()
	defer w.contain()
	var tasks sync.WaitGroup
	defer tasks.Wait()
	defer stop()
	// Per owner, keep the original 40 slots for control, imports and shared
	// traffic. Match the Client's web limit. The outer cap includes unsigned
	// handshakes, from before dialing through final connection cleanup.
	regular := make(chan struct{}, 40)
	web := make(chan struct{}, 6)
	pending := make(chan struct{}, cap(regular)+cap(web))
	for ctx.Err() == nil && current(w.pidfd) {
		w.listener.SetDeadline(time.Now().Add(300 * time.Millisecond))
		c, e := w.listener.AcceptUnix()
		if e != nil {
			if t, ok := e.(net.Error); ok && t.Timeout() {
				continue
			}
			return
		}
		select {
		case pending <- struct{}{}:
		default:
			c.Close()
			continue
		}
		// Pin the generation before any asynchronous dial or handshake. The same
		// signing key can reconnect while this socket is still negotiating.
		ctrl := w.control.Load()
		tasks.Add(1)
		go func() {
			defer tasks.Done()
			defer func() { <-pending }()
			w.serve(ctx, c, ctrl, regular, web)
		}()
	}
}
