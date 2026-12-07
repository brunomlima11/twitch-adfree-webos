// Fix for the VOD seek bar losing track of the playhead (Twitch TV build).
//
// Twitch's ScrubControlsRoot keeps the pending scrub target in a ref and
// only clears it in `useEffect(() => { ref.current && isPlaying && clear() },
// [isPlaying])`. Two problems:
//   1. A target of 0 is falsy, so after scrubbing to 0:00 it is never cleared.
//   2. It is only cleared when React sees isPlaying flip; if that transition is
//      missed the stale target survives.
// A stale target freezes the playhead in the UI, and every later Left/Right
// press starts from the stale value instead of the real position, so
// rewinding can jump forward (and vice versa).
//
// Scrubbing always pauses the player, so a target that is still set while the
// player is playing normally is stale. We clear it the same way Twitch does:
// reset the ref and notify the subscribers (the UI playhead).

const POLL_MS = 400;
// A target must stay unchanged this long before it can be treated as stale,
// so a fresh press is never erased while the pause is still propagating.
const SETTLE_MS = 1200;

let lastValue;
let lastChange = 0;

function findScrubRoot() {
  const range = document.querySelector('input[type=range]');
  if (!range) return null;
  const key = Object.keys(range).find(
    (k) =>
      k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance')
  );
  for (let f = key && range[key]; f; f = f.return) {
    const p = f.memoizedProps;
    if (p && p.playerController && p.onScrubbingSessionActivated) return f;
  }
  return null;
}

// The scrub target ref is the useRef right before the ref holding the
// subscriber Set. Duck-typed: babel swaps `Set` for a core-js polyfill, so
// `instanceof Set` fails against the page's native Set.
function isSetLike(v) {
  return (
    !!v &&
    typeof v.add === 'function' &&
    typeof v.has === 'function' &&
    typeof v.forEach === 'function'
  );
}

function findScrubRefs(fiber) {
  let prev = null;
  for (let h = fiber.memoizedState; h; h = h.next) {
    const s = h.memoizedState;
    const isRef =
      s && typeof s === 'object' && 'current' in s && Object.keys(s).length === 1;
    if (isRef && isSetLike(s.current) && prev) {
      return { target: prev, subscribers: s };
    }
    prev = isRef ? s : null;
  }
  return null;
}

function tick() {
  if (!location.pathname.startsWith('/videos/')) return;
  const fiber = findScrubRoot();
  if (!fiber) return;
  const refs = findScrubRefs(fiber);
  if (!refs) return;

  const now = Date.now();
  const value = refs.target.current;
  if (value !== lastValue) {
    lastValue = value;
    lastChange = now;
  }
  if (value === undefined || now - lastChange < SETTLE_MS) return;

  const player = fiber.memoizedProps.playerController;
  const video = document.querySelector('video');
  const playing =
    player &&
    typeof player.isPaused === 'function' &&
    !player.isPaused() &&
    video &&
    !video.paused &&
    !video.seeking &&
    video.readyState >= 3;
  if (!playing) return;

  refs.target.current = undefined;
  refs.subscribers.current.forEach((fn) => {
    try {
      fn(undefined);
    } catch (err) {
      console.warn('VOD seek fix: subscriber failed', err);
    }
  });
  lastValue = undefined;
}

// ---------------------------------------------------------------------------
// Consistent steps + auto-play.
//
// Twitch's scrubBack/scrubAhead accelerate on every press that comes less than
// 300 ms after the previous one (10 s, 14 s, 28 s, 51 s, 83 s... up to 5% of
// the VOD), so quick single presses jump by different amounts. We subscribe to
// the scrub target and, when the change comes from a key press, replace it:
//   - a single press always moves STEP_SECONDS;
//   - holding the key accelerates with the hold time.
// After AUTOPLAY_DELAY_MS without input the scrub is committed (seek + play),
// so there is no need to press OK.

const STEP_SECONDS = 15;
const HOLD_START_SPEED = 60; // video seconds per held second, doubles every second
const HOLD_MAX_SPEED_MIN = 600;
const HOLD_MAX_SPEED_FRACTION = 1 / 20; // of the VOD length per held second
const AUTOPLAY_DELAY_MS = 1000;

// keyCode -> direction (Left/Right, Rewind/FastForward media keys)
const KEY_DIRECTIONS = { 37: -1, 39: 1, 412: -1, 417: 1 };

const keysDown = new Map(); // keyCode -> { downAt, held, appliedAt }
let lastKeyEvent = null;
let pointerDown = false;
let autoplayTimer = null;
let subscribedSet = null;
let ownTarget; // last target we know of (ours or Twitch's)
let notifying = false;

function noteKeyDown(e) {
  if (!e || e === lastKeyEvent || !(e.keyCode in KEY_DIRECTIONS)) return;
  lastKeyEvent = e;
  const now = performance.now();
  const st = keysDown.get(e.keyCode);
  if (st) st.held = true;
  else keysDown.set(e.keyCode, { downAt: now, held: !!e.repeat, appliedAt: now });
}

window.addEventListener('keydown', noteKeyDown, true);
window.addEventListener(
  'keyup',
  (e) => {
    if (keysDown.delete(e.keyCode)) scheduleAutoplay();
  },
  true
);
window.addEventListener('blur', () => keysDown.clear());
window.addEventListener('mousedown', () => (pointerDown = true), true);
window.addEventListener('mouseup', () => (pointerDown = false), true);

function stepFor(st, totalSeconds) {
  const now = performance.now();
  if (!st || !st.held) {
    if (st) st.appliedAt = now;
    return STEP_SECONDS;
  }
  const heldFor = (now - st.downAt) / 1000;
  const maxSpeed = Math.max(
    HOLD_MAX_SPEED_MIN,
    totalSeconds * HOLD_MAX_SPEED_FRACTION
  );
  const speed = Math.min(HOLD_START_SPEED * Math.pow(2, heldFor), maxSpeed);
  const dt = Math.min(Math.max((now - st.appliedAt) / 1000, 0.01), 0.25);
  st.appliedAt = now;
  return Math.max(1, Math.round(speed * dt));
}

function publish(refs, value) {
  refs.target.current = value;
  notifying = true;
  try {
    refs.subscribers.current.forEach((fn) => {
      try {
        fn(value);
      } catch (err) {
        console.warn('VOD seek fix: subscriber failed', err);
      }
    });
  } finally {
    notifying = false;
  }
}

function scrubContext(fiber) {
  for (let f = fiber.child; f; f = f.child) {
    const v = f.memoizedProps && f.memoizedProps.value;
    if (v && typeof v.scrubCommit === 'function') return v;
  }
  return null;
}

function scheduleAutoplay() {
  if (autoplayTimer) clearTimeout(autoplayTimer);
  autoplayTimer = setTimeout(autoplay, AUTOPLAY_DELAY_MS);
}

function autoplay() {
  autoplayTimer = null;
  if (keysDown.size || pointerDown) return scheduleAutoplay();
  const fiber = findScrubRoot();
  const refs = fiber && findScrubRefs(fiber);
  if (!refs || refs.target.current === undefined) return;
  const ctx = scrubContext(fiber);
  if (ctx) ctx.scrubCommit();
}

function onTargetChange(fiber, refs, value) {
  if (notifying) return;
  const previous = ownTarget;
  ownTarget = value;
  if (value === undefined) {
    if (autoplayTimer) clearTimeout(autoplayTimer);
    autoplayTimer = null;
    return;
  }

  const e = window.event;
  if (e && e.type === 'keydown' && e.keyCode in KEY_DIRECTIONS) {
    noteKeyDown(e);
    const player = fiber.memoizedProps.playerController;
    const total = fiber.memoizedProps.totalVideoTimeSeconds;
    const base =
      previous !== undefined ? previous : Math.floor(player.getPosition());
    const step = stepFor(keysDown.get(e.keyCode), total);
    const wanted = Math.min(
      Math.max(base + KEY_DIRECTIONS[e.keyCode] * step, 0),
      total
    );
    if (wanted !== value) {
      ownTarget = wanted;
      refs.target.current = wanted;
      // Re-notify after Twitch's own notification loop finishes, otherwise a
      // UI subscriber registered after us receives Twitch's value last.
      Promise.resolve().then(() => {
        if (refs.target.current === wanted) publish(refs, wanted);
      });
    }
  }
  scheduleAutoplay();
}

function ensureSubscribed() {
  if (!location.pathname.startsWith('/videos/')) return;
  const fiber = findScrubRoot();
  const refs = fiber && findScrubRefs(fiber);
  if (!refs) return;
  if (!refs.subscribers.current) return;
  if (subscribedSet === refs.subscribers.current) return;
  subscribedSet = refs.subscribers.current;
  ownTarget = refs.target.current;
  subscribedSet.add((value) => {
    // re-resolve: the fiber object can change between renders
    const f = findScrubRoot();
    const r = f && findScrubRefs(f);
    if (r) onTargetChange(f, r, value);
  });
}

setInterval(() => {
  try {
    ensureSubscribed();
  } catch (err) {
    console.warn('VOD seek fix: subscribe failed', err);
  }
}, POLL_MS);

setInterval(() => {
  try {
    tick();
  } catch (err) {
    console.warn('VOD seek fix failed', err);
  }
}, POLL_MS);

export {};
