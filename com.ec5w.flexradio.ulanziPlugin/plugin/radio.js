// Radio model + command builders — pure logic, no I/O.
//
// Everything here is a function of (state, settings, input) -> string command,
// which is what makes the RIT arithmetic testable without a radio on the desk
// (see scripts/test-protocol.mjs).  app.js owns the sockets and the Studio
// event plumbing; this module owns "what should we send, given what the radio
// last told us".
//
// Two facts about the SmartSDR API shape everything below:
//
//   1. There is no server-side "toggle" or "increment" verb.  MOX, RIT, mode,
//      gain — all of them are absolute writes, so the plugin has to mirror the
//      radio's current value and compute the next one itself.
//   2. The radio broadcasts every change as a status message to all subscribed
//      clients, so the mirror stays honest even when the operator drives the
//      radio from SmartSDR at the same time.

// ─── Band plan ───────────────────────────────────────────────────────────
// Band centres for "band up" / "band down".  Carried over unchanged from the
// upstream TCI plugin so the two navigate identically.
export const BANDS = {
  '160m': 1900000,  '80m': 3800000,  '60m': 5357000,  '40m': 7200000,
  '30m': 10125000,  '20m': 14225000, '17m': 18118000, '15m': 21300000,
  '12m': 24940000,  '10m': 28400000, '6m':  50125000,
};
export const BAND_ORDER = Object.keys(BANDS);

// SmartSDR mode tokens.  Same cycle order as the TCI plugin.
export const MODE_CYCLE = ['USB', 'LSB', 'CW', 'DIGU', 'DIGL', 'AM', 'FM'];

// Property-inspector defaults.  Studio hands settings back as strings, so
// anything numeric goes through Number() in normalizeSettings().
export const DEFAULTS = {
  radio_host: '',            // blank = auto-discover on the LAN
  radio_port: 4992,
  step_hz: 10,               // VFO dial detent
  coarse_mult: 10,           // press+rotate multiplier
  press_action: 'toggle_rit', // VFO dial press: flip the dial between VFO and RIT
  rit_step_hz: 10,           // RIT dial detent / RIT up-down key
  rit_coarse_mult: 10,       // RIT press+rotate multiplier
  rit_max_hz: 99999,         // clamp; matches FlexLib's RITFreq range
  rit_press_action: 'clear', // RIT dial press
  gain_step: 5,              // AF / RF / mic step per press
};

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const clamp01_100 = (v) => clamp(v, 0, 100);

// `slice t` takes MHz, and status messages report RF_frequency in MHz too.
// Six decimals is 1 Hz resolution, the finest the radio tunes.
export const hzToMhz = (hz) => (hz / 1e6).toFixed(6);

export function normalizeSettings(raw = {}) {
  const merged = { ...DEFAULTS, ...raw };
  return {
    ...merged,
    step_hz:         Number(merged.step_hz)         || DEFAULTS.step_hz,
    coarse_mult:     Number(merged.coarse_mult)     || DEFAULTS.coarse_mult,
    rit_step_hz:     Number(merged.rit_step_hz)     || DEFAULTS.rit_step_hz,
    rit_coarse_mult: Number(merged.rit_coarse_mult) || DEFAULTS.rit_coarse_mult,
    rit_max_hz:      Number(merged.rit_max_hz)      || DEFAULTS.rit_max_hz,
    gain_step:       Number(merged.gain_step)       || DEFAULTS.gain_step,
  };
}

// ─── State ───────────────────────────────────────────────────────────────

export function createRadio() {
  return {
    slices: new Map(),      // index -> slice record (see sliceState)
    activeSlice: 0,
    transmitting: false,
    tuning: false,          // `transmit tune` carrier, not the ATU
    atuStatus: '',
    rfPower: 100,
    tunePower: 25,
    micLevel: 50,
  };
}

export function sliceState(radio, n) {
  let s = radio.slices.get(n);
  if (!s) {
    s = {
      inUse: false, active: false, tx: false,
      freqHz: 0, mode: 'USB',
      ritOn: false, ritFreq: 0,
      xitOn: false, xitFreq: 0,
      audioLevel: 50,
    };
    radio.slices.set(n, s);
  }
  return s;
}

// Which slice the actions operate on: the radio's selected slice, falling back
// to the lowest in-use one, falling back to 0 so a command still goes out on a
// cold start rather than being silently swallowed.
export function activeIndex(radio) {
  const act = radio.slices.get(radio.activeSlice);
  if (act && act.inUse) return radio.activeSlice;
  const inUse = [...radio.slices.entries()].filter(([, s]) => s.inUse).map(([n]) => n);
  return inUse.length ? Math.min(...inUse) : 0;
}

export function inUseSlices(radio) {
  return [...radio.slices.entries()]
    .filter(([, s]) => s.inUse)
    .map(([n]) => n)
    .sort((a, b) => a - b);
}

// ─── Status parsing ──────────────────────────────────────────────────────

// Split "a=1 b=xyz" tokens into [key, value] pairs.  A value containing '='
// survives intact because only the first '=' is treated as the separator.
function kvPairs(tokens) {
  const out = [];
  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq > 0) out.push([tok.slice(0, eq), tok.slice(eq + 1)]);
  }
  return out;
}

const isTrue = (v) => v === '1' || String(v).toLowerCase() === 'true' || String(v).toLowerCase() === 'on';

// Feed the payload of one "S<handle>|..." line.  Returns the object type it
// recognised, or null — handy in tests, ignored by app.js.
export function applyStatus(radio, payload) {
  const tokens = String(payload).trim().split(/\s+/);
  switch (tokens[0]) {
    case 'slice':
      applySliceStatus(radio, tokens);
      return 'slice';

    case 'transmit':
      for (const [k, v] of kvPairs(tokens.slice(1))) {
        switch (k) {
          case 'mox':       radio.transmitting = isTrue(v); break;
          case 'tune':      radio.tuning = isTrue(v); break;
          case 'rfpower':   radio.rfPower = clamp01_100(parseInt(v, 10) || 0); break;
          case 'tunepower': radio.tunePower = clamp01_100(parseInt(v, 10) || 0); break;
          // Mic gain is asymmetric: the radio REPORTS it as `mic_level` (seen
          // live on a FLEX-8400 running v4.2.20) while the documented SET
          // parameter is `miclevel`.  Accept both spellings on the way in —
          // see MIC_LEVEL_PARAM below for the way out.
          case 'mic_level':
          case 'miclevel':  radio.micLevel = clamp01_100(parseInt(v, 10) || 0); break;
          default: break;
        }
      }
      return 'transmit';

    case 'interlock': {
      const state = (kvPairs(tokens.slice(1)).find(([k]) => k === 'state') || [])[1];
      if (state) {
        // PTT_REQUESTED counts as transmitting so a MOX press followed
        // immediately by another correctly asks for un-key rather than
        // re-keying into a state that is already going to TX.
        radio.transmitting = state === 'TRANSMITTING' || state === 'PTT_REQUESTED';
      }
      return 'interlock';
    }

    case 'atu':
      for (const [k, v] of kvPairs(tokens.slice(1))) {
        if (k === 'status') radio.atuStatus = v;
      }
      return 'atu';

    default:
      return null;   // radio / pan / meter / client — nothing here acts on them
  }
}

function applySliceStatus(radio, tokens) {
  const n = parseInt(tokens[1], 10);
  if (Number.isNaN(n)) return;
  const s = sliceState(radio, n);

  for (const [k, v] of kvPairs(tokens.slice(2))) {
    switch (k) {
      case 'in_use':       s.inUse = isTrue(v); break;
      // RF_frequency arrives in MHz ("14.225000"); everything downstream works
      // in Hz so the ± steps stay integer arithmetic.
      case 'RF_frequency': s.freqHz = Math.round(parseFloat(v) * 1e6); break;
      case 'mode':         s.mode = v.toUpperCase(); break;
      case 'rit_on':       s.ritOn = isTrue(v); break;
      case 'rit_freq':     s.ritFreq = parseInt(v, 10) || 0; break;
      case 'xit_on':       s.xitOn = isTrue(v); break;
      case 'xit_freq':     s.xitFreq = parseInt(v, 10) || 0; break;
      case 'tx':           s.tx = isTrue(v); break;
      // audio_gain is the pre-v3 spelling of audio_level; both are 0-100.
      case 'audio_level':
      case 'audio_gain':   s.audioLevel = clamp01_100(parseInt(v, 10) || 0); break;
      case 'active':
        s.active = isTrue(v);
        if (s.active) radio.activeSlice = n;
        break;
      default: break;
    }
  }

  // A removed slice must not stay selected, or every later action would target
  // a slice that no longer exists.
  if (!s.inUse && radio.activeSlice === n) radio.activeSlice = activeIndex(radio);
}

// ─── Command builders ────────────────────────────────────────────────────
//
// Each returns a SmartSDR command string, or null when there is nothing
// sensible to send.  They also update the mirror optimistically: the radio
// echoes a status message for every change, which corrects us if it clamped or
// rejected the value — but waiting for that echo before computing the NEXT
// step would make a fast dial spin compute every step from a stale value.

export function cmdMoxToggle(radio)  { return `xmit ${radio.transmitting ? 0 : 1}`; }
export function cmdTuneToggle(radio) { return `transmit tune ${radio.tuning ? 'off' : 'on'}`; }
export function cmdAtuStart()        { return 'atu start'; }

export function cmdSetFreq(radio, n, hz) {
  sliceState(radio, n).freqHz = hz;
  return `slice t ${n} ${hzToMhz(hz)}`;
}

export function cmdSetMode(radio, mode) {
  const n = activeIndex(radio);
  sliceState(radio, n).mode = mode;
  return `slice s ${n} mode=${mode}`;
}

export function cmdModeNext(radio) {
  const s = sliceState(radio, activeIndex(radio));
  const i = MODE_CYCLE.indexOf(s.mode);
  return cmdSetMode(radio, MODE_CYCLE[(i + 1) % MODE_CYCLE.length]);
}

function closestBandIndex(freq) {
  let best = 0, bestDist = Infinity;
  for (let i = 0; i < BAND_ORDER.length; i++) {
    const dist = Math.abs(freq - BANDS[BAND_ORDER[i]]);
    if (dist < bestDist) { bestDist = dist; best = i; }
  }
  return best;
}

export function cmdBandUp(radio) {
  const n = activeIndex(radio);
  const i = Math.min(closestBandIndex(sliceState(radio, n).freqHz) + 1, BAND_ORDER.length - 1);
  return cmdSetFreq(radio, n, BANDS[BAND_ORDER[i]]);
}

export function cmdBandDown(radio) {
  const n = activeIndex(radio);
  const i = Math.max(closestBandIndex(sliceState(radio, n).freqHz) - 1, 0);
  return cmdSetFreq(radio, n, BANDS[BAND_ORDER[i]]);
}

// Unlike TCI, the radio has a real notion of a selected slice — `active=1`
// moves the selection and every other client sees it move too.
export function cmdSliceCycle(radio) {
  const inUse = inUseSlices(radio);
  if (inUse.length < 2) return null;
  const cur = inUse.indexOf(activeIndex(radio));
  const next = inUse[(cur + 1) % inUse.length];
  radio.activeSlice = next;
  return `slice s ${next} active=1`;
}

export function cmdVfoStep(radio, cfg, direction, coarse) {
  const n = activeIndex(radio);
  const step = cfg.step_hz * (coarse ? cfg.coarse_mult : 1);
  return cmdSetFreq(radio, n, sliceState(radio, n).freqHz + direction * step);
}

// ─── RIT ─────────────────────────────────────────────────────────────────
//
// The reason this fork exists.  TCI can only switch RIT on and off; the radio's
// own API exposes the offset itself as a slice property, in Hz.  It is an
// ABSOLUTE value — there is no "RIT +1" command — so "up" means "whatever the
// radio last told us, plus one step".

export function cmdRitStep(radio, cfg, direction, coarse) {
  const n = activeIndex(radio);
  const s = sliceState(radio, n);
  const step = cfg.rit_step_hz * (coarse ? cfg.rit_coarse_mult : 1);
  const next = clamp(s.ritFreq + direction * step, -cfg.rit_max_hz, cfg.rit_max_hz);

  // Pinned at the limit with RIT already on: nothing to say to the radio.
  if (next === s.ritFreq && s.ritOn) return null;

  s.ritFreq = next;
  s.ritOn = true;

  // rit_on=1 rides along in the same command.  With RIT off the radio accepts
  // the offset but doesn't apply it, so the first click of the dial would be
  // silent; switching it on as a side effect of moving it is what a physical
  // RIT knob does.
  return `slice s ${n} rit_on=1 rit_freq=${next}`;
}

export function cmdRitToggle(radio) {
  const n = activeIndex(radio);
  const s = sliceState(radio, n);
  s.ritOn = !s.ritOn;
  return `slice s ${n} rit_on=${s.ritOn ? 1 : 0}`;
}

// Zero the offset but leave RIT enabled — the same as tapping CLR on a front
// panel, so the operator can walk back off frequency again immediately.
export function cmdRitClear(radio) {
  const n = activeIndex(radio);
  sliceState(radio, n).ritFreq = 0;
  return `slice s ${n} rit_freq=0`;
}

// ─── Gain ────────────────────────────────────────────────────────────────

export function cmdAfGain(radio, cfg, direction) {
  const n = activeIndex(radio);
  const s = sliceState(radio, n);
  const v = clamp01_100(s.audioLevel + direction * cfg.gain_step);
  s.audioLevel = v;
  return `slice s ${n} audio_level=${v}`;
}

export function cmdRfGain(radio, cfg, direction) {
  const v = clamp01_100(radio.rfPower + direction * cfg.gain_step);
  radio.rfPower = v;
  return `transmit set rfpower=${v}`;
}

// Unlike TCI (where mic_level is non-standard and AetherSDR ignores it), the
// radio's own API does expose mic gain, so these keys actually do something.
//
// The parameter name is the one place the API is inconsistent: the wiki
// documents `transmit set miclevel=`, but the radio's own status stream calls
// the property `mic_level`.  We can't settle which spelling the setter wants
// without writing to somebody's radio, so start with the documented one and
// let app.js flip this to the other on a rejection.
export const MIC_LEVEL_PARAM = { name: 'miclevel', alternate: 'mic_level' };

export function cmdMicGain(radio, cfg, direction) {
  const v = clamp01_100(radio.micLevel + direction * cfg.gain_step);
  radio.micLevel = v;
  return `transmit set ${MIC_LEVEL_PARAM.name}=${v}`;
}
