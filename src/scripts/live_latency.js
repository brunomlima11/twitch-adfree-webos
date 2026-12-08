import { configRead } from '../config.js';
import { LIVE_LOW_LATENCY } from '../constants/config.constants.js';

// Keeps live streams close to real time on the TV.
//
// The TV build plays live with hls.js and, unlike the web/mobile players:
//   - does not ask usher for `fast_bread=true`, so the playlists carry no
//     #EXT-X-TWITCH-PREFETCH segments and each segment is only fetched after
//     it is complete;
//   - runs hls.js with lowLatencyMode off, so it never catches up after
//     falling behind (and the LG decoder ignores playbackRate anyway).
// Measured on the C1: ~7.9 s behind the segment timestamps.
//
// 1. XHR hook: add fast_bread=true to the usher request and strip Twitch's
//    PREFETCH hints. hls.js on this old LG build cannot safely use them as
//    regular fragments: the hint URL is not the final segment URL, so turning
//    it into an EXTINF fragment causes a media-sequence mismatch on refresh or
//    quality switch. The completed segments are still 2 s with fast_bread.
// 2. Buffer trim: the player keeps 3-5 s of buffer it never uses. When the
//    smallest buffer seen over the last WINDOW_MS is above the safety margin,
//    jump forward inside the buffer by the excess. Each stall raises the
//    margin, so a bad connection settles at a safe value.

const USHER = /usher\.ttvnw\.net\/api\/channel\/hls\//;
const PLAYLIST = /\.playlist\.ttvnw\.net\/v1\/playlist\//;
const PREFETCH = '#EXT-X-TWITCH-PREFETCH:';

const TICK_MS = 500;
const WINDOW_MS = 6000;
// Every seek freezes the LG decoder for ~0.6 s, even inside the buffer, so
// only jump when it gains clearly more than that.
const MIN_JUMP_S = 1;
const OWN_SEEK_GRACE_MS = 2000;
const SAFETY_START_S = 1.5;
const SAFETY_STEP_S = 0.5;
const SAFETY_MAX_S = 4;

function enabled() {
  try {
    return !!configRead(LIVE_LOW_LATENCY);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- playlists

function rewritePlaylist(text) {
  if (text.indexOf(PREFETCH) === -1) return text;
  // A Twitch PREFETCH URL is a temporary partial-object URL. It is usually
  // different from the final URL for the same media sequence. Feeding it to
  // hls.js as a normal fragment makes the next playlist report
  // `media sequence mismatch` (especially during an ABR level switch).
  return text
    .split('\n')
    .filter((line) => !line.startsWith(PREFETCH))
    .join('\n');
}

(function hookXhr() {
  const proto = XMLHttpRequest.prototype;
  const open = proto.open;
  proto.open = function (method, url, ...rest) {
    let u = String(url);
    this.__tafPlaylist = false;
    this.__tafCache = undefined;
    if (enabled()) {
      if (USHER.test(u) && !/[?&]fast_bread=/.test(u)) {
        u += (u.indexOf('?') === -1 ? '?' : '&') + 'fast_bread=true';
      }
      this.__tafPlaylist = PLAYLIST.test(u);
    }
    return open.call(this, method, u, ...rest);
  };

  for (const prop of ['responseText', 'response']) {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc || !desc.get) continue;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get() {
        const value = desc.get.call(this);
        if (
          !this.__tafPlaylist ||
          this.readyState !== 4 ||
          typeof value !== 'string'
        ) {
          return value;
        }
        if (!this.__tafCache || this.__tafCache[0] !== value) {
          this.__tafCache = [value, rewritePlaylist(value)];
        }
        return this.__tafCache[1];
      }
    });
  }
})();

// ------------------------------------------------------------- buffer trim

let samples = []; // [time, bufferAhead]
let safety = SAFETY_START_S;
let currentVideo = null;
let ownSeekAt = 0;

function bufferAhead(video) {
  const t = video.currentTime;
  const b = video.buffered;
  for (let i = 0; i < b.length; i++) {
    if (t >= b.start(i) - 0.1 && t <= b.end(i)) return b.end(i) - t;
  }
  return 0;
}

function watchVideo(video) {
  if (video === currentVideo) return;
  currentVideo = video;
  samples = [];
  safety = SAFETY_START_S;
  video.addEventListener('waiting', () => {
    samples = [];
    // Our own jump always causes a short `waiting`; any other stall while
    // live means the margin is too thin for this connection.
    const ownSeek = performance.now() - ownSeekAt < OWN_SEEK_GRACE_MS;
    if (!ownSeek && video.duration === Infinity && !video.paused) {
      safety = Math.min(safety + SAFETY_STEP_S, SAFETY_MAX_S);
    }
  });
  video.addEventListener('seeking', () => {
    if (performance.now() - ownSeekAt > OWN_SEEK_GRACE_MS) samples = [];
  });
  video.addEventListener('pause', () => (samples = []));
}

function tick() {
  if (!enabled() || location.pathname.startsWith('/videos/')) return;
  const video = document.querySelector('video');
  if (!video) return;
  watchVideo(video);
  if (
    video.duration !== Infinity ||
    video.paused ||
    video.seeking ||
    video.readyState < 3
  ) {
    samples = [];
    return;
  }

  const now = performance.now();
  samples.push([now, bufferAhead(video)]);
  samples = samples.filter(([t]) => now - t <= WINDOW_MS);
  if (now - samples[0][0] < WINDOW_MS - TICK_MS) return;

  const minAhead = Math.min(...samples.map(([, b]) => b));
  const jump = minAhead - safety;
  if (jump < MIN_JUMP_S) return;

  ownSeekAt = now;
  video.currentTime += jump;
  samples = [];
}

setInterval(() => {
  try {
    tick();
  } catch (err) {
    console.warn('Live low latency failed', err);
  }
}, TICK_MS);

export {};
