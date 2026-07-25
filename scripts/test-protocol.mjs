// test-protocol.mjs — offline checks for the radio model and the wire client.
//
// There is no FLEX on the bench in CI (or on most contributors' desks), so the
// parts that can be verified without one are verified here:
//
//   * radio.js  — pure logic: status parsing and every command builder, with
//                 the RIT arithmetic covered in detail since that is the whole
//                 point of this fork.
//   * flexClient.js — spoken against a fake radio over a real TCP socket:
//                 V/H prologue, command/response correlation, status
//                 dispatch, and lines split across packet boundaries.
//
//   node scripts/test-protocol.mjs

import net from 'net';
import assert from 'assert/strict';

import FlexClient from '../com.ec5w.flexradio.ulanziPlugin/plugin/flexClient.js';
import { createPressTracker } from '../com.ec5w.flexradio.ulanziPlugin/plugin/dialGesture.js';
import {
  createRadio, applyStatus, sliceState, activeIndex, normalizeSettings,
  cmdMoxToggle, cmdTuneToggle, cmdAtuStart, cmdSetMode, cmdModeNext,
  cmdBandUp, cmdBandDown, cmdSliceCycle, cmdVfoStep,
  cmdRitStep, cmdRitToggle, cmdRitClear,
  cmdAfGain, cmdRfGain, cmdMicGain, MIC_LEVEL_PARAM,
} from '../com.ec5w.flexradio.ulanziPlugin/plugin/radio.js';

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}

const CFG = normalizeSettings({});

// A radio with one in-use slice on 20m, which is the state every action below
// would meet in practice.
function radioWithSlice(overrides = '') {
  const r = createRadio();
  applyStatus(r, `slice 0 in_use=1 RF_frequency=14.225000 mode=USB rit_on=0 rit_freq=0 audio_level=50 active=1 tx=1 ${overrides}`);
  return r;
}

// ─── Status parsing ──────────────────────────────────────────────────────

test('slice status populates the mirror', () => {
  const r = radioWithSlice();
  const s = sliceState(r, 0);
  assert.equal(s.inUse, true);
  assert.equal(s.freqHz, 14225000);        // MHz on the wire -> Hz internally
  assert.equal(s.mode, 'USB');
  assert.equal(s.audioLevel, 50);
  assert.equal(r.activeSlice, 0);
});

test('slice status reads rit_on / rit_freq', () => {
  const r = radioWithSlice();
  applyStatus(r, 'slice 0 rit_on=1 rit_freq=-250');
  const s = sliceState(r, 0);
  assert.equal(s.ritOn, true);
  assert.equal(s.ritFreq, -250);
});

test('a removed slice stops being the active one', () => {
  const r = radioWithSlice();
  applyStatus(r, 'slice 1 in_use=1 RF_frequency=7.100000 mode=LSB');
  applyStatus(r, 'slice 0 in_use=0');
  assert.equal(activeIndex(r), 1);
});

test('interlock TRANSMITTING sets the TX mirror', () => {
  const r = createRadio();
  applyStatus(r, 'interlock state=TRANSMITTING source=SW');
  assert.equal(r.transmitting, true);
  applyStatus(r, 'interlock state=RECEIVE');
  assert.equal(r.transmitting, false);
});

test('PTT_REQUESTED counts as transmitting', () => {
  const r = createRadio();
  applyStatus(r, 'interlock state=PTT_REQUESTED reason= source=SW');
  assert.equal(r.transmitting, true);
});

test('transmit status reads rfpower / miclevel / tune', () => {
  const r = createRadio();
  applyStatus(r, 'transmit rfpower=42 tunepower=25 miclevel=63 tune=1 mox=0');
  assert.equal(r.rfPower, 42);
  assert.equal(r.micLevel, 63);
  assert.equal(r.tuning, true);
  assert.equal(r.transmitting, false);
});

// Captured verbatim from a FLEX-8400 running SmartSDR v4.2.20.  The radio
// spells the property `mic_level`, not the `miclevel` the wiki documents for
// the setter — the reason applyStatus accepts both.
test('real FLEX-8400 transmit status decodes, mic_level spelling included', () => {
  const r = createRadio();
  applyStatus(r, 'transmit freq=14.251600 rfpower=100 tunepower=10 tx_slice_mode=USB hwalc_enabled=0 inhibit=0 dax=0 sb_monitor=0 mon_gain_sb=61 mon_pan_sb=50 met_in_rx=1 am_carrier_level=92 mic_selection=MIC mic_level=83 mic_boost=0 mic_bias=0 mic_acc=1 compander=0 compander_level=71');
  assert.equal(r.rfPower, 100);
  assert.equal(r.tunePower, 10);
  assert.equal(r.micLevel, 83);
});

// Also captured verbatim — this is the shape the RIT fields actually arrive in.
test('real FLEX-8400 slice status decodes RIT/XIT and the active flag', () => {
  const r = createRadio();
  applyStatus(r, 'slice 0 in_use=1 sample_rate=24000 RF_frequency=14.251600 client_handle=0x6EF38D40 index_letter=A rit_on=0 rit_freq=0 xit_on=0 xit_freq=0 rxant=ANT1 mode=USB wide=0 filter_lo=100 filter_hi=2800 step=100 step_list=1,10,50,100,500,1000,2000,3000 agc_mode=slow tx=0 active=1 audio_level=50 audio_pan=50 audio_mute=0 mode_list=LSB,USB,AM,CW,DIGL,DIGU,SAM,FM,NFM,DFM,RTTY');
  const s = sliceState(r, 0);
  assert.equal(s.inUse, true);
  assert.equal(s.freqHz, 14251600);
  assert.equal(s.mode, 'USB');
  assert.equal(s.ritOn, false);
  assert.equal(s.ritFreq, 0);
  assert.equal(s.audioLevel, 50);
  assert.equal(s.active, true);
  assert.equal(activeIndex(r), 0);
  // A RIT click against that real state:
  assert.equal(cmdRitStep(r, CFG, +1, false), 'slice s 0 rit_on=1 rit_freq=10');
});

test('real FLEX-8400 interlock and atu lines decode', () => {
  const r = createRadio();
  applyStatus(r, 'interlock tx_client_handle=0x00000000 state=RECEIVE reason= source= tx_allowed=0 amplifier=');
  assert.equal(r.transmitting, false);
  applyStatus(r, 'atu status=TUNE_BYPASS atu_enabled=1 memories_enabled=1 using_mem=1');
  assert.equal(r.atuStatus, 'TUNE_BYPASS');
});

test('unknown status objects are ignored, not crashed on', () => {
  const r = createRadio();
  assert.equal(applyStatus(r, 'gps lat=0 lon=0'), null);
  assert.equal(applyStatus(r, 'radio slices=4 panadapters=4'), null);
});

// ─── RIT — the reason this fork exists ───────────────────────────────────

test('RIT up sends an absolute offset and enables RIT', () => {
  const r = radioWithSlice();
  assert.equal(cmdRitStep(r, CFG, +1, false), 'slice s 0 rit_on=1 rit_freq=10');
});

test('RIT up accumulates across clicks', () => {
  const r = radioWithSlice();
  cmdRitStep(r, CFG, +1, false);
  cmdRitStep(r, CFG, +1, false);
  assert.equal(cmdRitStep(r, CFG, +1, false), 'slice s 0 rit_on=1 rit_freq=30');
});

test('RIT down goes negative', () => {
  const r = radioWithSlice();
  cmdRitStep(r, CFG, -1, false);
  assert.equal(cmdRitStep(r, CFG, -1, false), 'slice s 0 rit_on=1 rit_freq=-20');
});

test('RIT press+rotate applies the coarse multiplier', () => {
  const r = radioWithSlice();
  assert.equal(cmdRitStep(r, CFG, +1, true), 'slice s 0 rit_on=1 rit_freq=100');
});

test('RIT step honours the configured step size', () => {
  const r = radioWithSlice();
  const cfg = normalizeSettings({ rit_step_hz: '50', rit_coarse_mult: '10' });
  assert.equal(cmdRitStep(r, cfg, +1, false), 'slice s 0 rit_on=1 rit_freq=50');
  assert.equal(cmdRitStep(r, cfg, +1, true),  'slice s 0 rit_on=1 rit_freq=550');
});

test('RIT clamps at the configured limit', () => {
  const r = radioWithSlice();
  const cfg = normalizeSettings({ rit_step_hz: 100, rit_max_hz: 250 });
  cmdRitStep(r, cfg, +1, false);   // 100
  cmdRitStep(r, cfg, +1, false);   // 200
  assert.equal(cmdRitStep(r, cfg, +1, false), 'slice s 0 rit_on=1 rit_freq=250');
  // Pinned at the limit with RIT already on: nothing left to send.
  assert.equal(cmdRitStep(r, cfg, +1, false), null);
});

test('RIT follows the radio when the operator moves it in SmartSDR', () => {
  const r = radioWithSlice();
  cmdRitStep(r, CFG, +1, false);                     // plugin thinks +10
  applyStatus(r, 'slice 0 rit_on=1 rit_freq=500');   // operator dragged it in the GUI
  // Next click must build on 500, not on the plugin's stale 10.
  assert.equal(cmdRitStep(r, CFG, +1, false), 'slice s 0 rit_on=1 rit_freq=510');
});

test('RIT acts on the active slice, not always slice 0', () => {
  const r = radioWithSlice();
  applyStatus(r, 'slice 1 in_use=1 RF_frequency=7.100000 mode=LSB rit_freq=0');
  applyStatus(r, 'slice 0 active=0');
  applyStatus(r, 'slice 1 active=1');
  assert.equal(cmdRitStep(r, CFG, +1, false), 'slice s 1 rit_on=1 rit_freq=10');
});

test('RIT toggle flips against the mirrored state', () => {
  const r = radioWithSlice();
  assert.equal(cmdRitToggle(r), 'slice s 0 rit_on=1');
  assert.equal(cmdRitToggle(r), 'slice s 0 rit_on=0');
});

test('RIT clear zeroes the offset without disabling RIT', () => {
  const r = radioWithSlice();
  cmdRitStep(r, CFG, +1, true);
  assert.equal(cmdRitClear(r), 'slice s 0 rit_freq=0');
  assert.equal(sliceState(r, 0).ritFreq, 0);
  // ...and the next click starts again from zero.
  assert.equal(cmdRitStep(r, CFG, +1, false), 'slice s 0 rit_on=1 rit_freq=10');
});

// ─── Everything else ─────────────────────────────────────────────────────

test('MOX toggles against the mirrored TX state', () => {
  const r = createRadio();
  assert.equal(cmdMoxToggle(r), 'xmit 1');
  applyStatus(r, 'interlock state=TRANSMITTING');
  assert.equal(cmdMoxToggle(r), 'xmit 0');
});

test('TUNE toggles the carrier', () => {
  const r = createRadio();
  assert.equal(cmdTuneToggle(r), 'transmit tune on');
  applyStatus(r, 'transmit tune=1');
  assert.equal(cmdTuneToggle(r), 'transmit tune off');
});

test('ATU start', () => {
  assert.equal(cmdAtuStart(), 'atu start');
});

test('VFO step tunes the slice in MHz', () => {
  const r = radioWithSlice();
  assert.equal(cmdVfoStep(r, CFG, +1, false), 'slice t 0 14.225010');
  assert.equal(cmdVfoStep(r, CFG, -1, true),  'slice t 0 14.224910');
});

test('mode set and cycle', () => {
  const r = radioWithSlice();
  assert.equal(cmdSetMode(r, 'CW'), 'slice s 0 mode=CW');
  assert.equal(cmdModeNext(r), 'slice s 0 mode=DIGU');
});

test('band up / down jump to the next band centre', () => {
  const r = radioWithSlice();
  assert.equal(cmdBandUp(r), 'slice t 0 18.118000');
  assert.equal(cmdBandDown(r), 'slice t 0 14.225000');
});

test('slice cycle moves the radio selection', () => {
  const r = radioWithSlice();
  assert.equal(cmdSliceCycle(r), null, 'a single slice has nothing to cycle to');
  applyStatus(r, 'slice 1 in_use=1 RF_frequency=7.100000');
  assert.equal(cmdSliceCycle(r), 'slice s 1 active=1');
});

test('AF gain steps the slice audio level and clamps at 100', () => {
  const r = radioWithSlice();
  assert.equal(cmdAfGain(r, CFG, +1), 'slice s 0 audio_level=55');
  for (let i = 0; i < 20; i++) cmdAfGain(r, CFG, +1);
  assert.equal(cmdAfGain(r, CFG, +1), 'slice s 0 audio_level=100');
});

test('RF power and mic level use transmit set', () => {
  const r = radioWithSlice();
  applyStatus(r, 'transmit rfpower=50 mic_level=50');
  assert.equal(cmdRfGain(r, CFG, +1), 'transmit set rfpower=55');
  assert.equal(cmdMicGain(r, CFG, -1), `transmit set ${MIC_LEVEL_PARAM.name}=45`);
});

test('gain clamps at 0 rather than going negative', () => {
  const r = radioWithSlice();
  applyStatus(r, 'transmit rfpower=3');
  assert.equal(cmdRfGain(r, CFG, -1), 'transmit set rfpower=0');
});

// ─── Dial press vs press-and-rotate ──────────────────────────────────────
//
// Coarse tuning is press-and-hold-while-rotating, so a dialdown always precedes
// it.  Acting on dialdown would flip the VFO/RIT mode (or key the transmitter,
// on the MOX binding) every time the operator reaches for a coarse step.

function fakeTimers() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimer: (fn) => { const id = ++seq; timers.set(id, fn); return id; },
    clearTimer: (id) => { timers.delete(id); },
    runAll: () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } },
    pending: () => timers.size,
  };
}

function pressHarness() {
  const clock = fakeTimers();
  const fired = [];
  const tracker = createPressTracker({
    onPress: (ctx) => fired.push(ctx),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { clock, fired, tracker };
}

test('a tap fires the press action once, on release', () => {
  const { clock, fired, tracker } = pressHarness();
  tracker.down('k');
  assert.deepEqual(fired, [], 'must not fire on the press itself');
  tracker.up('k');
  assert.deepEqual(fired, ['k']);
  clock.runAll();
  assert.deepEqual(fired, ['k'], 'the hold timer must not fire a second time');
});

test('press + rotate never fires the press action', () => {
  const { clock, fired, tracker } = pressHarness();
  tracker.down('k');
  tracker.rotate('k');      // coarse step
  tracker.rotate('k');
  tracker.up('k');
  clock.runAll();
  assert.deepEqual(fired, []);
});

test('press and hold without rotating fires on the timer, and only once', () => {
  const { clock, fired, tracker } = pressHarness();
  tracker.down('k');
  clock.runAll();           // device never sent dialup
  assert.deepEqual(fired, ['k']);
  tracker.up('k');          // a late dialup must not double-fire
  assert.deepEqual(fired, ['k']);
});

test('rotating with no press in flight is ignored', () => {
  const { clock, fired, tracker } = pressHarness();
  tracker.rotate('k');
  tracker.up('k');
  clock.runAll();
  assert.deepEqual(fired, []);
});

test('presses are tracked per dial, not globally', () => {
  const { fired, tracker } = pressHarness();
  tracker.down('a');
  tracker.down('b');
  tracker.rotate('b');      // b is coarse-stepping
  tracker.up('b');
  tracker.up('a');          // a was a clean tap
  assert.deepEqual(fired, ['a']);
});

test('forget cancels a press in flight and leaks no timer', () => {
  const { clock, fired, tracker } = pressHarness();
  tracker.down('k');
  tracker.forget('k');
  assert.equal(clock.pending(), 0);
  clock.runAll();
  tracker.up('k');
  assert.deepEqual(fired, []);
});

test('a missing dialup does not leak the previous timer', () => {
  const { clock, tracker } = pressHarness();
  tracker.down('k');
  tracker.down('k');
  assert.equal(clock.pending(), 1, 'the stale timer should have been cleared');
});

test('the dial press defaults to switching VFO/RIT', () => {
  assert.equal(normalizeSettings({}).press_action, 'toggle_rit');
  assert.equal(normalizeSettings({ press_action: 'mox' }).press_action, 'mox');
});

// ─── Wire protocol, against a fake radio ─────────────────────────────────

// Minimal stand-in for a FLEX: sends the V/H prologue, answers every command
// with an OK response, and can push status lines on demand.
function startFakeRadio({ onCommand } = {}) {
  return new Promise((resolve) => {
    const commands = [];
    let live = null;

    const server = net.createServer((socket) => {
      live = socket;
      socket.setEncoding('utf8');
      socket.write('V1.4.0.0\n');
      socket.write('H6F4EC23D\n');

      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          const t = line.trim();
          if (!t) continue;
          const bar = t.indexOf('|');
          const seq = t.slice(1, bar);
          const cmd = t.slice(bar + 1);
          commands.push(cmd);
          const reply = onCommand ? onCommand(cmd) : null;
          socket.write(`R${seq}|00000000|${reply ?? ''}\n`);
        }
      });
      socket.on('error', () => { /* client hung up mid-test */ });
    });

    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        commands,
        pushStatus: (payload) => live && live.write(`S6F4EC23D|${payload}\n`),
        pushRaw: (text) => live && live.write(text),
        close: () => new Promise((done) => { try { live?.destroy(); } catch (_) {} server.close(done); }),
      });
    });
  });
}

const waitFor = (emitter, event, ms = 3000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`timed out waiting for "${event}"`)), ms);
  emitter.once(event, (...args) => { clearTimeout(timer); resolve(args); });
});

const silent = () => {};

await testAsync('client reaches ready on the V/H prologue', async () => {
  const fake = await startFakeRadio();
  const client = new FlexClient({ logger: silent });
  client.connect('127.0.0.1', fake.port);
  const [info] = await waitFor(client, 'ready');
  assert.equal(info.handle, '6F4EC23D');
  assert.equal(info.version, '1.4.0.0');
  assert.equal(client.connected, true);
  client.disconnect();
  await fake.close();
});

await testAsync('commands are sequenced and their replies correlated', async () => {
  const fake = await startFakeRadio({ onCommand: (cmd) => (cmd === 'slice list' ? '0,1' : '') });
  const client = new FlexClient({ logger: silent });
  client.connect('127.0.0.1', fake.port);
  await waitFor(client, 'ready');

  const listed = await new Promise((resolve) => client.send('slice list', (err, msg) => resolve({ err, msg })));
  assert.equal(listed.err, null);
  assert.equal(listed.msg, '0,1');

  client.sendChecked('slice s 0 rit_on=1 rit_freq=10');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fake.commands, ['slice list', 'slice s 0 rit_on=1 rit_freq=10']);

  client.disconnect();
  await fake.close();
});

await testAsync('status lines reach the app and drive the mirror', async () => {
  const fake = await startFakeRadio();
  const client = new FlexClient({ logger: silent });
  const r = createRadio();
  client.on('status', (payload) => applyStatus(r, payload));
  client.connect('127.0.0.1', fake.port);
  await waitFor(client, 'ready');

  fake.pushStatus('slice 0 in_use=1 RF_frequency=14.074000 mode=DIGU rit_on=1 rit_freq=-120');
  await new Promise((res) => setTimeout(res, 50));

  const s = sliceState(r, 0);
  assert.equal(s.freqHz, 14074000);
  assert.equal(s.mode, 'DIGU');
  assert.equal(s.ritFreq, -120);
  // And a RIT click computed from a state the radio actually reported:
  assert.equal(cmdRitStep(r, CFG, +1, false), 'slice s 0 rit_on=1 rit_freq=-110');

  client.disconnect();
  await fake.close();
});

await testAsync('lines split across TCP packets are reassembled', async () => {
  const fake = await startFakeRadio();
  const client = new FlexClient({ logger: silent });
  const seen = [];
  client.on('status', (payload) => seen.push(payload));
  client.connect('127.0.0.1', fake.port);
  await waitFor(client, 'ready');

  // One status message dribbled out in three writes, then a CRLF-terminated
  // one, to prove the accumulator and the line splitter both behave.
  fake.pushRaw('S0|slice 0 rit_');
  await new Promise((res) => setTimeout(res, 20));
  fake.pushRaw('freq=42 rit_on=1');
  await new Promise((res) => setTimeout(res, 20));
  fake.pushRaw('\r\nS0|interlock state=RECEIVE\r\n');
  await new Promise((res) => setTimeout(res, 50));

  assert.deepEqual(seen, ['slice 0 rit_freq=42 rit_on=1', 'interlock state=RECEIVE']);

  client.disconnect();
  await fake.close();
});

await testAsync('commands sent while disconnected are dropped, not thrown', async () => {
  const client = new FlexClient({ logger: silent });
  const result = await new Promise((resolve) => client.send('xmit 1', (err) => resolve(err)));
  assert.equal(result, 'NOTCONNECTED');
  assert.equal(client.sendChecked('xmit 1'), -1);
});

// ─── Report ──────────────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL  ${f}`);
process.exit(failures.length ? 1 : 0);
