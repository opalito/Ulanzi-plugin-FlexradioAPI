// Telling a press apart from a press-and-rotate.
//
// The dial's "coarse step" gesture is press-and-hold-while-rotating, which
// means Studio emits a dialdown FIRST and the hold-rotate events after it.  So
// acting on dialdown directly — which is what the upstream plugin does — fires
// the press action every time you reach for a coarse step.  With MOX bound to
// the press that keys the transmitter; with the VFO/RIT toggle bound to it the
// dial silently changes what it controls halfway through a tuning move.
//
// This tracker defers the press until it knows which gesture it was:
//
//   tap                     -> fires on dialup, immediately
//   press, hold, no rotate  -> fires on the hold timer (in case the device
//                              never sends dialup at all)
//   press + rotate          -> never fires
//
// Timers are injectable so the tests can drive them without waiting.

export function createPressTracker({
  onPress,
  holdMs = 350,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  // context -> { rotated, fired, timer }
  const pending = new Map();

  function fire(context) {
    const entry = pending.get(context);
    if (!entry || entry.rotated || entry.fired) return;
    entry.fired = true;
    onPress(context);
  }

  return {
    down(context) {
      // A second dialdown without an intervening dialup means we missed one.
      // Drop the stale entry rather than leaking its timer.
      const stale = pending.get(context);
      if (stale) clearTimer(stale.timer);

      const entry = { rotated: false, fired: false, timer: null };
      entry.timer = setTimer(() => fire(context), holdMs);
      pending.set(context, entry);
    },

    // Call for every rotate event.  Rotations with no press in flight are not
    // this tracker's business and are ignored.
    rotate(context) {
      const entry = pending.get(context);
      if (!entry || entry.fired) return;
      entry.rotated = true;
      clearTimer(entry.timer);
    },

    up(context) {
      const entry = pending.get(context);
      if (!entry) return;
      clearTimer(entry.timer);
      pending.delete(context);
      if (!entry.fired && !entry.rotated) onPress(context);
    },

    // Studio removed the action — drop any press still in flight for it.
    forget(context) {
      const entry = pending.get(context);
      if (!entry) return;
      clearTimer(entry.timer);
      pending.delete(context);
    },
  };
}
