// FlexRadio discovery — find the radio on the LAN without the operator having
// to type an IP address.
//
// A FLEX-6000/8000 broadcasts a discovery packet to 255.255.255.255:4992 about
// once a second.  Modern firmware (v1.1.3+) wraps it in a VITA-49 extension
// packet, stream ID 0x800 / class ID 0x534CFFFF, whose payload is a plain
// ASCII string of space-separated key=value pairs:
//
//   "model=FLEX-6600 serial=1234-5678-9012-3456 version=3.4.21.9 name=Shack_6600
//    callsign=G0JKN ip=192.168.1.50 port=4992 ..."
//
// We do not need a real VITA-49 parser for this.  The payload is the only
// printable ASCII in the datagram, so locating `model=` and scraping key=value
// pairs from there is both simpler and tolerant of the header/field churn
// between firmware revisions.
//
// Note on ports: the wiki's "Discovery protocol" page says 4991, which is the
// general VITA-49 *streaming* port.  Discovery specifically goes to 4992 (the
// same number as the TCP command port).  We bind both so neither reading of
// the docs can leave us deaf.

import dgram from 'dgram';

export const DISCOVERY_PORTS = [4992, 4991];

// Spaces in the radio's name are sent as underscores; the docs say to convert
// them back for display.
function unmangle(value) {
  return value.replace(/_/g, ' ');
}

function parsePayload(buf) {
  // latin1 keeps every byte 1:1 so binary header bytes can't corrupt offsets.
  const text = buf.toString('latin1');
  const start = text.indexOf('model=');
  if (start < 0) return null;

  const fields = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)=([^\s\0]*)/g;
  re.lastIndex = start;
  let m;
  while ((m = re.exec(text)) !== null) fields[m[1]] = m[2];

  if (!fields.ip) return null;

  return {
    ip: fields.ip,
    port: parseInt(fields.port, 10) || 4992,
    model: fields.model || 'FLEX',
    serial: fields.serial || '',
    version: fields.version || '',
    nickname: unmangle(fields.nickname || fields.name || ''),
    callsign: fields.callsign || '',
    raw: fields,
  };
}

// Listen for discovery broadcasts and call onRadio(radio) for each distinct
// radio seen.  Returns a stop() function.
export function watch(onRadio, { logger = console.log } = {}) {
  const sockets = [];
  const seen = new Map();   // serial|ip -> last payload, so we only report changes

  for (const port of DISCOVERY_PORTS) {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    sock.on('error', (err) => {
      // A port already held by SmartSDR / another client is normal and not
      // fatal — we still have the other port, and reuseAddr usually lets us
      // share anyway.
      logger(`[discovery] udp/${port} unavailable: ${err.message}`);
      try { sock.close(); } catch (_) { /* already closed */ }
    });

    sock.on('message', (buf) => {
      const radio = parsePayload(buf);
      if (!radio) return;
      const key = radio.serial || radio.ip;
      const fingerprint = `${radio.ip}:${radio.port}:${radio.version}`;
      if (seen.get(key) === fingerprint) return;      // already told the caller
      seen.set(key, fingerprint);
      logger(`[discovery] found ${radio.model} "${radio.nickname}" at ${radio.ip}:${radio.port} (v${radio.version})`);
      onRadio(radio);
    });

    try {
      sock.bind(port, () => {
        try { sock.setBroadcast(true); } catch (_) { /* not required to receive */ }
        logger(`[discovery] listening on udp/${port}`);
      });
      sockets.push(sock);
    } catch (err) {
      logger(`[discovery] could not bind udp/${port}: ${err.message}`);
    }
  }

  return function stop() {
    for (const sock of sockets) {
      try { sock.close(); } catch (_) { /* already closed */ }
    }
    sockets.length = 0;
  };
}

// One-shot convenience wrapper: resolve with the first radio seen, or null if
// nothing answers within timeoutMs.
export function discoverOnce({ timeoutMs = 10000, logger = console.log } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const stop = watch((radio) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop();
      resolve(radio);
    }, { logger });

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      stop();
      logger(`[discovery] no radio seen in ${timeoutMs}ms`);
      resolve(null);
    }, timeoutMs);
  });
}
