// FlexRadio SmartSDR TCP/IP API client
//
// Replaces the TCI WebSocket transport of the upstream AetherSDR plugin with a
// raw TCP socket straight to the radio's command API (port 4992).  The wire
// protocol is line-oriented ASCII — nothing here needs a third-party library,
// only Node's built-in `net`.
//
// Wire protocol (per the SmartSDR TCP/IP API wiki):
//
//   radio -> client, once on connect:
//     V<d.e.a.b>                  API version, e.g. "V1.4.0.0"
//     H<handle>                   our 32-bit client handle in hex, e.g. "H6F4EC23D"
//
//   client -> radio:
//     C[D]<seq>|<command>\n       "D" requests debug output; seq is ours to pick
//
//   radio -> client, replying to a command:
//     R<seq>|<hex_status>|<message>[|<debug>]
//     hex_status 00000000 == OK, anything else is an error code
//
//   radio -> client, asynchronous:
//     S<handle>|<object> <field=value> ...     status update (handle 0 = system)
//     M<code>|<text>                           human-readable message
//
// Only the client half of the API lives here.  Interpreting status payloads
// (slices, interlock, transmit) is the app's job — see app.js.

import net from 'net';
import { EventEmitter } from 'events';

export const FLEX_API_PORT = 4992;

// Radio replies use this for "everything went fine".
const STATUS_OK = '00000000';

export default class FlexClient extends EventEmitter {
  constructor({ logger = console.log } = {}) {
    super();
    this.log = logger;

    this.host = null;
    this.port = FLEX_API_PORT;

    this.socket = null;
    this.rx = '';                  // partial-line accumulator
    this.seq = 0;
    this.pending = new Map();      // seq -> callback(errCode, message)

    this.handle = null;            // our client handle, hex string (no "H")
    this.version = null;
    this.ready = false;            // true once the radio has sent V + H

    this.wantConnection = false;   // false after an explicit disconnect()
    this.retryMs = 1000;           // exponential backoff, capped
    this.retryTimer = null;
  }

  // ─── Connection lifecycle ──────────────────────────────────────────────

  connect(host, port = FLEX_API_PORT) {
    this.wantConnection = true;
    this.host = host;
    this.port = port || FLEX_API_PORT;
    this._openSocket();
  }

  disconnect() {
    this.wantConnection = false;
    this._clearRetry();
    this._teardown();
  }

  get connected() {
    return this.ready;
  }

  _openSocket() {
    this._teardown();
    if (!this.host) {
      this.log('[flex] no host set — nothing to connect to');
      return;
    }

    this.log(`[flex] connecting to ${this.host}:${this.port}`);
    const sock = net.createConnection({ host: this.host, port: this.port });
    this.socket = sock;

    sock.setEncoding('utf8');
    sock.setNoDelay(true);
    // OS-level keepalive.  We deliberately do NOT send the API's own
    // `keepalive enable` command: that one obliges us to ping at least once a
    // second and drops the socket after 15s of silence.  TCP keepalive plus
    // reconnect-on-close gives us the same liveness guarantee without the
    // per-second traffic.
    sock.setKeepAlive(true, 10000);

    sock.on('connect', () => {
      this.log(`[flex] TCP connected to ${this.host}:${this.port} — waiting for V/H prologue`);
      this.retryMs = 1000;
    });

    sock.on('data', (chunk) => this._onData(chunk));

    sock.on('error', (err) => {
      this.log(`[flex] socket error: ${err.message}`);
      this.emit('error', err);
    });

    sock.on('close', () => {
      const wasReady = this.ready;
      this.ready = false;
      this.handle = null;
      this._failPending('socket closed');
      if (wasReady) this.emit('close');
      this.log('[flex] socket closed');
      this._scheduleRetry();
    });
  }

  _teardown() {
    if (!this.socket) return;
    try {
      this.socket.removeAllListeners();
      this.socket.destroy();
    } catch (_) { /* already gone */ }
    this.socket = null;
    this.rx = '';
    this.ready = false;
    this.handle = null;
    this._failPending('reconnecting');
  }

  _scheduleRetry() {
    if (!this.wantConnection || this.retryTimer) return;
    const delay = this.retryMs;
    this.log(`[flex] retrying in ${Math.round(delay / 1000)}s`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this._openSocket();
    }, delay);
    this.retryMs = Math.min(this.retryMs * 2, 30000);
  }

  _clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  // ─── Sending ───────────────────────────────────────────────────────────

  // Send a command.  `cb(errCode, message)` fires when the radio replies;
  // errCode is null on success, otherwise the hex status string.
  // Returns the sequence number used, or -1 if the command was dropped.
  send(cmd, cb) {
    if (!this.socket || !this.ready) {
      this.log(`[flex] DROPPED (not connected): ${cmd}`);
      if (cb) cb('NOTCONNECTED', 'not connected');
      return -1;
    }
    const seq = ++this.seq;
    if (cb) this.pending.set(seq, cb);
    const line = `C${seq}|${cmd}\n`;
    this.log(`[flex] -> ${line.trim()}`);
    try {
      this.socket.write(line);
    } catch (err) {
      this.pending.delete(seq);
      this.log(`[flex] write failed: ${err.message}`);
      if (cb) cb('WRITEFAILED', err.message);
      return -1;
    }
    return seq;
  }

  // Fire-and-forget, but complain in the log if the radio rejects it.  This is
  // what every action in app.js uses — a keypress has nowhere to report an
  // error to, so the log is the only place it can land.
  sendChecked(cmd) {
    return this.send(cmd, (errCode, message) => {
      if (errCode) this.log(`[flex] !! "${cmd}" rejected: ${errCode} ${message || ''}`.trim());
    });
  }

  _failPending(reason) {
    for (const [, cb] of this.pending) {
      try { cb('ABORTED', reason); } catch (_) { /* callback's problem */ }
    }
    this.pending.clear();
  }

  // ─── Receiving ─────────────────────────────────────────────────────────

  _onData(chunk) {
    this.rx += chunk;
    // Lines are terminated with 0x0D, 0x0A or both; split on either and drop
    // the empties that CRLF leaves behind.
    const lines = this.rx.split(/\r\n|\r|\n/);
    this.rx = lines.pop();          // last element is the incomplete tail
    for (const line of lines) {
      const t = line.trim();
      if (t) this._onLine(t);
    }
  }

  _onLine(line) {
    switch (line[0]) {
      case 'V':
        this.version = line.slice(1);
        this.log(`[flex] radio API version ${this.version}`);
        this._maybeReady();
        break;

      case 'H':
        this.handle = line.slice(1);
        this.log(`[flex] client handle ${this.handle}`);
        this._maybeReady();
        break;

      case 'R': {
        // R<seq>|<hex>|<message>[|<debug>]
        const parts = line.slice(1).split('|');
        const seq = parseInt(parts[0], 10);
        const hex = (parts[1] || '').trim();
        const message = parts[2] || '';
        const cb = this.pending.get(seq);
        if (cb) {
          this.pending.delete(seq);
          cb(hex === STATUS_OK || hex === '0' ? null : hex, message);
        }
        this.emit('response', { seq, hex, message });
        break;
      }

      case 'S': {
        // S<handle>|<object> <field=value> ...
        const bar = line.indexOf('|');
        if (bar < 0) break;
        const fromHandle = line.slice(1, bar);
        const payload = line.slice(bar + 1);
        this.emit('status', payload, fromHandle);
        break;
      }

      case 'M': {
        // M<code>|<text> — informational / warning from the radio.
        const bar = line.indexOf('|');
        const text = bar >= 0 ? line.slice(bar + 1) : line.slice(1);
        this.log(`[flex] message: ${text}`);
        this.emit('message', text);
        break;
      }

      default:
        this.log(`[flex] <? ${line}`);
    }
  }

  // The radio sends V then H back-to-back; we're only usable once both have
  // landed, so gate 'ready' on having seen the pair.
  _maybeReady() {
    if (this.ready || !this.handle || !this.version) return;
    this.ready = true;
    this.log('[flex] ready');
    this.emit('ready', { handle: this.handle, version: this.version });
  }
}
