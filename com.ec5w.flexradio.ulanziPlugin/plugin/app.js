// FlexRadio Controller — Ulanzi Studio plugin
//
// Bridges Ulanzi Studio (which manages the D100H dial / LCD button device over
// Bluetooth) directly to a FLEX-6000/8000's SmartSDR TCP/IP API on port 4992.
// Studio sends us button-press + dial events; we translate them into SmartSDR
// commands and ship them straight to the radio — no TCI bridge, no desktop app
// in the middle.
//
// Forked from Nigel Fenton's aethersdr-ulanzi-plugin, which drives AetherSDR
// over TCI.  The reason for the fork: TCI has no RIT-offset verb — it can only
// switch RIT on and off (`rit_enable`), so a dial cannot nudge the offset up
// and down.  The radio's own API exposes it as a slice property, and that is
// what this plugin drives.  See plugin/radio.js for the arithmetic.
//
// This file is the glue: sockets, Studio events, per-action settings.  All the
// "what should we send" logic lives in radio.js so it can be tested without a
// radio (scripts/test-protocol.mjs).

import UlanziApi from '../libs/common-node/index.js';
import FlexClient, { FLEX_API_PORT } from './flexClient.js';
import * as discovery from './discovery.js';
import { createPressTracker } from './dialGesture.js';
import {
  createRadio, applyStatus, sliceState, activeIndex, normalizeSettings,
  cmdMoxToggle, cmdTuneToggle, cmdAtuStart, cmdSetMode, cmdModeNext,
  cmdBandUp, cmdBandDown, cmdSliceCycle, cmdVfoStep,
  cmdRitStep, cmdRitToggle, cmdRitClear,
  cmdAfGain, cmdRfGain, cmdMicGain, MIC_LEVEL_PARAM,
} from './radio.js';

const PLUGIN_UUID = 'com.ec5w.flexradio.controller';

// Per-action settings, keyed by Studio's context string.
const ACTION_CACHES = {};

// What the VFO dial is tuning right now, per action instance: 'vfo' or 'rit'.
// Pressing the dial flips it (see onDialPress) so one encoder covers both.
const DIAL_MODES = {};

// Where we think the radio is.  Blank host means "let discovery decide".
const conn = { host: '', port: FLEX_API_PORT };

const radio = createRadio();
const flex = new FlexClient({ logger: console.log });

// ─── Radio connection ────────────────────────────────────────────────────

let discoveryStop = null;

function startDiscovery() {
  if (discoveryStop) return;
  console.log('[flex] no radio host configured — auto-discovering on the LAN');
  discoveryStop = discovery.watch((found) => {
    if (conn.host) return;                                   // operator set a host meanwhile
    if (flex.connected && flex.host === found.ip) return;    // already on this radio
    console.log(`[flex] auto-selecting ${found.model} "${found.nickname}" at ${found.ip}:${found.port}`);
    flex.connect(found.ip, found.port);
  }, { logger: console.log });
}

function stopDiscovery() {
  if (!discoveryStop) return;
  discoveryStop();
  discoveryStop = null;
}

function applyConnection() {
  if (conn.host) {
    stopDiscovery();
    flex.connect(conn.host, conn.port);
  } else {
    flex.disconnect();
    startDiscovery();
  }
}

// The plugin keeps ONE connection shared by every action, so the first action
// to carry a host wins and any later change reconnects everything.
function maybeReconnect(settings) {
  if (!settings) return;
  if (settings.radio_host === undefined && settings.radio_port === undefined) return;
  const host = String(settings.radio_host ?? '').trim();
  const port = Number(settings.radio_port) || FLEX_API_PORT;
  if (host === conn.host && port === conn.port) return;
  conn.host = host;
  conn.port = port;
  applyConnection();
}

flex.on('ready', () => {
  // Fresh connection: the mirror is worthless, throw it away and let the
  // subscriptions repopulate it.
  radio.slices.clear();

  // Deliberately NOT sending `client gui` — that claims the sole-GUI role on
  // v1/v2 firmware and would boot SmartSDR off the radio.  We ride alongside
  // whatever GUI the operator is running.
  //
  // `client program` is documented as "not yet implemented" on some firmware,
  // so its reply is swallowed rather than logged as a failure.
  flex.send('client program UlanziDeck-Flex', () => {});

  flex.sendChecked('sub slice all');
  flex.sendChecked('sub tx all');
  flex.sendChecked('sub radio all');
  flex.sendChecked('sub atu all');

  // Seed the slice map so the first keypress has something to aim at without
  // waiting for an unsolicited status update.
  flex.send('slice list', (err, message) => {
    if (err) return;
    for (const tok of String(message).split(',')) {
      const n = parseInt(tok.trim(), 10);
      if (!Number.isNaN(n)) sliceState(radio, n).inUse = true;
    }
  });
});

flex.on('status', (payload) => {
  // Slice updates carry the RIT offset, so repaint the Dial Mode key — that
  // keeps the readout honest when the operator moves RIT from SmartSDR rather
  // than from the deck.  scheduleFaces coalesces the burst a dial spin causes.
  if (applyStatus(radio, payload) === 'slice') scheduleFaces();
});

flex.on('close', () => console.log('[flex] disconnected from radio'));

// ─── Settings ────────────────────────────────────────────────────────────

function settingsFor(context) {
  const raw = (ACTION_CACHES[context] && ACTION_CACHES[context].settings) || {};
  return normalizeSettings(raw);
}

// ─── Studio API ──────────────────────────────────────────────────────────

const $UD = new UlanziApi();
$UD.connect(PLUGIN_UUID);

// Single funnel for everything the actions produce, so "nothing to do" and
// "not connected" are reported the same way everywhere.
function dispatch(cmd) {
  if (!cmd) {
    console.log('[flex] no command for that action in the current radio state');
    return;
  }
  flex.sendChecked(cmd);
}

// Mic gain is the one action whose parameter spelling the docs and the radio
// disagree on (`miclevel` vs `mic_level` — see radio.js).  Send the current
// best guess; if the radio rejects it, swap to the other spelling, remember
// that, and retry once.  After the first press the plugin knows which one this
// firmware wants and stops guessing.
let micSpellingSettled = false;

function dispatchMicGain(cmd) {
  if (!cmd) return;
  flex.send(cmd, (errCode, message) => {
    if (!errCode) { micSpellingSettled = true; return; }
    if (errCode === 'NOTCONNECTED' || errCode === 'ABORTED' || micSpellingSettled) {
      console.log(`[flex] !! "${cmd}" rejected: ${errCode} ${message || ''}`.trim());
      return;
    }
    const [old, next] = [MIC_LEVEL_PARAM.name, MIC_LEVEL_PARAM.alternate];
    MIC_LEVEL_PARAM.name = next;
    MIC_LEVEL_PARAM.alternate = old;
    micSpellingSettled = true;
    const retry = cmd.replace(`${old}=`, `${next}=`);
    console.log(`[flex] mic gain: radio rejected "${old}", retrying as "${next}"`);
    flex.sendChecked(retry);
  });
}

$UD.onConnected(() => {
  console.log(`[studio] connected as ${PLUGIN_UUID}`);
  applyConnection();          // no settings yet -> starts discovery
});

$UD.onClose(() => console.log('[studio] disconnected'));
$UD.onError((err) => console.log(`[studio] error: ${err}`));

$UD.onAdd((jsn) => {
  // Studio's add event uses `uuid` (action CLASS) + `actionid` (instance), not
  // `action`.  Store the class UUID so the dispatch switches below can match
  // against `${PLUGIN_UUID}.mox` etc.
  ACTION_CACHES[jsn.context] = { actionId: jsn.uuid, settings: jsn.param || {} };
  // A freshly placed dial always starts on the VFO, whatever a previous
  // occupant of this key was left on.
  delete DIAL_MODES[jsn.context];
  maybeReconnect(jsn.param);
  // Paint the new tile straight away so a Dial Mode key isn't blank until the
  // operator touches something.
  scheduleFaces();
});

$UD.onClear((jsn) => {
  if (!jsn.param) return;
  for (const item of jsn.param) {
    delete ACTION_CACHES[item.context];
    delete DIAL_MODES[item.context];
    press.forget(item.context);
  }
});

$UD.onParamFromPlugin((jsn) => {
  if (ACTION_CACHES[jsn.context]) ACTION_CACHES[jsn.context].settings = jsn.param || {};
  maybeReconnect(jsn.param);
});

// ─── Keypad ──────────────────────────────────────────────────────────────

$UD.onKeyDown((jsn) => {
  const cache = ACTION_CACHES[jsn.context];
  if (!cache) {
    console.log(`[keydown] no cache for context=${jsn.context} uuid=${jsn.uuid}`);
    return;
  }
  console.log(`[keydown] ${cache.actionId}`);
  const cfg = settingsFor(jsn.context);

  switch (cache.actionId) {
    case `${PLUGIN_UUID}.mox`:         dispatch(cmdMoxToggle(radio));  break;
    case `${PLUGIN_UUID}.tune`:        dispatch(cmdTuneToggle(radio)); break;
    case `${PLUGIN_UUID}.atu`:         dispatch(cmdAtuStart());        break;
    case `${PLUGIN_UUID}.modeCycle`:   dispatch(cmdModeNext(radio));   break;
    case `${PLUGIN_UUID}.bandUp`:      dispatch(cmdBandUp(radio));     break;
    case `${PLUGIN_UUID}.bandDown`:    dispatch(cmdBandDown(radio));   break;
    case `${PLUGIN_UUID}.sliceCycle`:  dispatch(cmdSliceCycle(radio)); break;

    // Indicator key for a screenless encoder: shows what the dial is tuning,
    // and switches it.
    case `${PLUGIN_UUID}.dialMode`:    toggleDialMode();               break;

    // RIT — the toggle plus the up/down/clear trio for keypad-only devices.
    case `${PLUGIN_UUID}.ritToggle`:   dispatch(cmdRitToggle(radio));               break;
    case `${PLUGIN_UUID}.ritUp`:       dispatch(cmdRitStep(radio, cfg, +1, false)); break;
    case `${PLUGIN_UUID}.ritDown`:     dispatch(cmdRitStep(radio, cfg, -1, false)); break;
    case `${PLUGIN_UUID}.ritClear`:    dispatch(cmdRitClear(radio));                break;

    // Direct-mode actions — for pages that prefer explicit keys over cycling.
    case `${PLUGIN_UUID}.modeUsb`:     dispatch(cmdSetMode(radio, 'USB'));  break;
    case `${PLUGIN_UUID}.modeLsb`:     dispatch(cmdSetMode(radio, 'LSB'));  break;
    case `${PLUGIN_UUID}.modeCw`:      dispatch(cmdSetMode(radio, 'CW'));   break;
    case `${PLUGIN_UUID}.modeDigu`:    dispatch(cmdSetMode(radio, 'DIGU')); break;

    // Gain trio — each press is ±gain_step against the mirrored current value.
    case `${PLUGIN_UUID}.afGainUp`:    dispatch(cmdAfGain(radio, cfg, +1));  break;
    case `${PLUGIN_UUID}.afGainDown`:  dispatch(cmdAfGain(radio, cfg, -1));  break;
    case `${PLUGIN_UUID}.rfGainUp`:    dispatch(cmdRfGain(radio, cfg, +1));  break;
    case `${PLUGIN_UUID}.rfGainDown`:  dispatch(cmdRfGain(radio, cfg, -1));  break;
    case `${PLUGIN_UUID}.micGainUp`:   dispatchMicGain(cmdMicGain(radio, cfg, +1)); break;
    case `${PLUGIN_UUID}.micGainDown`: dispatchMicGain(cmdMicGain(radio, cfg, -1)); break;

    default:
      console.log(`[keydown] unhandled action: ${cache.actionId}`);
  }
});

// ─── Encoder (dial) ──────────────────────────────────────────────────────
//
// The TCI plugin bound the dial globally to VFO because it had only one
// encoder action.  There are two now (VFO Tune and RIT Tune), so the rotate
// handler dispatches on the action UUID carried in the event.
//
// The VFO action can additionally flip between tuning the VFO and tuning RIT,
// so one dial covers both without giving up a key (see DIAL_MODES above).

const dialMode = (context) => DIAL_MODES[context] || 'vfo';

// Studio's rotateEvent is one of left / right / hold-left / hold-right.  At
// least one build emits "hold—right" with an em-dash, so match loosely rather
// than comparing for equality.
const rotateDirection = (ev) => (/right/i.test(String(ev)) ? +1 : -1);
const rotateIsCoarse  = (ev) => /hold/i.test(String(ev));

const contextsFor = (suffix) =>
  Object.keys(ACTION_CACHES).filter((ctx) => ACTION_CACHES[ctx].actionId === `${PLUGIN_UUID}.${suffix}`);

// A deck has one encoder in practice, so "the dial mode" is whatever the first
// VFO action is set to.  Storage stays per-context so a multi-encoder device
// would still behave.
function currentDialMode() {
  const [first] = contextsFor('vfo');
  return first ? dialMode(first) : 'vfo';
}

// Repaint every face that can show the dial mode: the VFO tile itself, and any
// Dial Mode indicator keys.  State 0/1 index each action's States array in
// manifest.json.
//
// The D100H's encoder has NO screen, which is what the Dial Mode key exists
// for — but the VFO tile is updated too, since other Ulanzi devices do have a
// display behind the dial and Studio simply ignores the call when there isn't
// one.
//
// The caption is the RIT offset whenever RIT is on, regardless of which mode
// the dial is in, so the key doubles as a live RIT readout — including when
// the operator moves RIT from SmartSDR.
function refreshFaces() {
  const state = currentDialMode() === 'rit' ? 1 : 0;
  const s = sliceState(radio, activeIndex(radio));
  const caption = s.ritOn ? `${s.ritFreq > 0 ? '+' : ''}${s.ritFreq}` : '';
  for (const ctx of [...contextsFor('vfo'), ...contextsFor('dialMode')]) {
    try {
      $UD.setStateIcon(ctx, state, caption);
    } catch (err) {
      console.log(`[studio] could not update a face: ${err.message}`);
    }
  }
}

// Spinning the dial fires a rotate per detent, and the radio echoes a status
// message for each one.  The radio needs every step; the LCD does not.
let faceTimer = null;
function scheduleFaces() {
  if (faceTimer) return;
  faceTimer = setTimeout(() => { faceTimer = null; refreshFaces(); }, 120);
}

function setDialMode(mode) {
  for (const ctx of contextsFor('vfo')) DIAL_MODES[ctx] = mode;
  console.log(`[dial] now tuning ${mode.toUpperCase()}`);
  refreshFaces();
}

const toggleDialMode = () => setDialMode(currentDialMode() === 'rit' ? 'vfo' : 'rit');

// What a clean press does, once the tracker has ruled out press-and-rotate.
function onDialPress(context) {
  const cache = ACTION_CACHES[context];
  if (!cache) return;
  const cfg = settingsFor(context);

  if (cache.actionId === `${PLUGIN_UUID}.vfo`) {
    switch (cfg.press_action) {
      case 'toggle_rit':  toggleDialMode();             break;
      case 'mox':         dispatch(cmdMoxToggle(radio));  break;
      case 'slice_cycle': dispatch(cmdSliceCycle(radio)); break;
      case 'mode_cycle':  dispatch(cmdModeNext(radio));   break;
      case 'none':        break;
      default:            dispatch(cmdMoxToggle(radio));  break;
    }
    return;
  }

  if (cache.actionId === `${PLUGIN_UUID}.ritTune`) {
    switch (cfg.rit_press_action) {
      case 'clear':  dispatch(cmdRitClear(radio));  break;
      case 'toggle': dispatch(cmdRitToggle(radio)); break;
      case 'none':   break;
      default:       dispatch(cmdRitClear(radio));  break;
    }
  }
}

const press = createPressTracker({ onPress: onDialPress });

$UD.onDialRotate((jsn) => {
  const cache = ACTION_CACHES[jsn.context];
  if (!cache) return;

  // Tell the tracker first: a rotate arriving while the dial is held means
  // this is a coarse-step gesture, not a press.
  press.rotate(jsn.context);

  const cfg = settingsFor(jsn.context);
  const dir = rotateDirection(jsn.rotateEvent);
  const coarse = rotateIsCoarse(jsn.rotateEvent);

  switch (cache.actionId) {
    case `${PLUGIN_UUID}.vfo`:
      if (dialMode(jsn.context) === 'rit') {
        dispatch(cmdRitStep(radio, cfg, dir, coarse));
      } else {
        dispatch(cmdVfoStep(radio, cfg, dir, coarse));
      }
      break;
    case `${PLUGIN_UUID}.ritTune`:
      dispatch(cmdRitStep(radio, cfg, dir, coarse));
      break;
    default:
      break;
  }
});

$UD.onDialDown((jsn) => press.down(jsn.context));
$UD.onDialUp((jsn) => press.up(jsn.context));

// ─── Crash hooks ─────────────────────────────────────────────────────────
process.on('unhandledRejection', (err) => console.error('[unhandled]', err));
process.on('uncaughtException',  (err) => console.error('[crash]', err));
