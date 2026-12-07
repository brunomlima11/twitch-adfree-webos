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

setInterval(() => {
  try {
    tick();
  } catch (err) {
    console.warn('VOD seek fix failed', err);
  }
}, POLL_MS);

export {};
