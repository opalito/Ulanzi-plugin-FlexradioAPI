// probe-radio.mjs — read-only troubleshooting tool.
//
// Finds the radio (or takes an IP), connects to the SmartSDR TCP/IP API,
// subscribes, and prints both the raw status stream and the state the plugin
// decodes from it.  Useful for answering "is the plugin seeing my RIT?" without
// involving Ulanzi Studio at all.
//
// STRICTLY READ-ONLY: it sends `sub ...` and `slice list` and nothing else.  No
// command in here can change a single radio setting.
//
//   node scripts/probe-radio.mjs                 # auto-discover
//   node scripts/probe-radio.mjs 192.168.1.50    # explicit IP
//   node scripts/probe-radio.mjs 192.168.1.50 20 # ...and run for 20 seconds

import FlexClient from '../com.ec5w.flexradio.ulanziPlugin/plugin/flexClient.js';
import * as discovery from '../com.ec5w.flexradio.ulanziPlugin/plugin/discovery.js';
import { createRadio, applyStatus, activeIndex } from '../com.ec5w.flexradio.ulanziPlugin/plugin/radio.js';

const [hostArg, secondsArg] = process.argv.slice(2);
const seconds = Number(secondsArg) || 15;

const radio = createRadio();

function summarise() {
  console.log('\n─── decoded state ───────────────────────────────────────────');
  console.log(`  active slice : ${activeIndex(radio)}`);
  console.log(`  transmitting : ${radio.transmitting}   tune carrier: ${radio.tuning}`);
  console.log(`  rfpower      : ${radio.rfPower}   tunepower: ${radio.tunePower}   miclevel: ${radio.micLevel}`);
  if (radio.atuStatus) console.log(`  atu          : ${radio.atuStatus}`);
  for (const [n, s] of [...radio.slices.entries()].sort((a, b) => a[0] - b[0])) {
    if (!s.inUse) continue;
    const mhz = (s.freqHz / 1e6).toFixed(6);
    console.log(
      `  slice ${n}${s.active ? '*' : ' '}     : ${mhz} MHz  ${s.mode.padEnd(4)}  ` +
      `RIT ${s.ritOn ? 'ON ' : 'off'} ${String(s.ritFreq).padStart(6)} Hz   ` +
      `XIT ${s.xitOn ? 'ON ' : 'off'} ${String(s.xitFreq).padStart(6)} Hz   ` +
      `AF ${s.audioLevel}${s.tx ? '   [TX]' : ''}`
    );
  }
  console.log('─────────────────────────────────────────────────────────────');
}

async function resolveHost() {
  if (hostArg) return { ip: hostArg, port: 4992 };
  console.log('Listening for a discovery broadcast...');
  const found = await discovery.discoverOnce({ timeoutMs: 10000, logger: console.log });
  if (!found) {
    console.error('No radio found. Pass the IP explicitly: node scripts/probe-radio.mjs <ip>');
    process.exit(1);
  }
  return found;
}

const target = await resolveHost();

const client = new FlexClient({ logger: console.log });
client.on('status', (payload, handle) => {
  console.log(`  S${handle}| ${payload}`);
  applyStatus(radio, payload);
});

client.on('ready', () => {
  client.sendChecked('sub slice all');
  client.sendChecked('sub tx all');
  client.sendChecked('sub radio all');
  client.sendChecked('sub atu all');
  client.send('slice list', (err, msg) => console.log(`  slice list -> ${err ? err : msg}`));
});

client.connect(target.ip, target.port);

setTimeout(() => {
  summarise();
  client.disconnect();
  process.exit(0);
}, seconds * 1000);
