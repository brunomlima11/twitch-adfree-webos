import { configRead, configAddChangeListener } from '../config.js';
import { ENABLE_VOD_CHAT } from '../constants/config.constants.js';
import {
  twitchGraphQLEndpoint,
  tvClientId,
  contentTypeJson
} from '../constants/requests.constants.js';

/**
 * VOD (past broadcast) chat replay.
 *
 * The embedded TV build (lg.tv.twitch.tv) does NOT include Twitch's native
 * VOD chat replay component — that feature was stripped from the TV web app,
 * which is why the chat panel is empty on a past broadcast. This script
 * re-implements it: it reads the broadcast's video.currentTime and pulls the
 * matching chat messages from Twitch's public GQL endpoint
 * (VideoCommentsByOffsetOrCursor, the same op the web player uses for replay)
 * and renders them into its own synced panel.
 */
(function () {
  const VOD_ROUTE = /^\/videos\/(\d+)/;
  const POLL_MS = 700; // how often we re-check video.currentTime
  const BUFFER_AHEAD = 15; // seconds of chat we fetch ahead of playhead
  const MAX_PAGES_PER_TICK = 3; // avoid hammering the API on a big jump
  const MAX_RENDERED = 250; // keep the DOM bounded
  const SEEK_THRESHOLD = 2; // seconds; |delta| beyond this is a seek
  const EMOTE_URL = 'https://static-cdn.jtvnw.net/emoticons/v1/%s/1.0';

  let videoEl = null;
  let currentVideoId = null;
  let state = null; // per-video fetch/render state (see resetState)
  let panel = null;
  let messagesEl = null;
  let counterEl = null;
  let pollTimer = null;

  resetState();

  function resetState() {
    state = {
      fetched: [], // sorted by contentOffsetSeconds
      lastOffset: null, // contentOffsetSeconds of the last fetched node
      hasNextPage: true,
      inFlight: false,
      started: false,
      lastSeen: null,
      renderKey: undefined
    };
  }

  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function emoteImg(emoteID) {
    // Only numeric emote IDs resolve on the static CDN; anything else falls
    // back to the literal emote code in the text.
    if (!/^\d+$/.test(String(emoteID))) {
      return null;
    }
    return EMOTE_URL.replace('%s', emoteID);
  }

  function buildMessageNode(node) {
    const row = document.createElement('div');
    row.className = 'taf-vod-chat-msg';

    const time = document.createElement('span');
    time.className = 'taf-vod-chat-time';
    time.textContent = fmtTime(node.contentOffsetSeconds);
    row.appendChild(time);

    const commenter = node.commenter || {};
    const name = document.createElement('span');
    name.className = 'taf-vod-chat-user';
    name.textContent = (commenter.displayName || commenter.login || 'anonymous') + ': ';
    const color = node.message && node.message.userColor;
    if (color && /^#[0-9a-f]{6}$/i.test(color)) {
      name.style.color = color;
    }
    row.appendChild(name);

    const text = document.createElement('span');
    text.className = 'taf-vod-chat-text';
    const fragments = (node.message && node.message.fragments) || [];
    fragments.forEach((frag) => {
      const url = frag.emote ? emoteImg(frag.emote.emoteID, frag.text) : null;
      if (url) {
        const img = document.createElement('img');
        img.src = url;
        img.alt = frag.text;
        img.className = 'taf-vod-chat-emote';
        img.onerror = () => {
          img.remove();
        };
        text.appendChild(img);
      }
      text.appendChild(document.createTextNode(frag.text || ''));
    });
    row.appendChild(text);

    return row;
  }

  function createPanel() {
    if (panel) return;
    panel = document.createElement('div');
    panel.className = 'taf-vod-chat';

    const header = document.createElement('div');
    header.className = 'taf-vod-chat-header';
    const title = document.createElement('span');
    title.className = 'taf-vod-chat-title';
    title.textContent = 'VOD Chat Replay';
    counterEl = document.createElement('span');
    counterEl.className = 'taf-vod-chat-count';
    counterEl.textContent = '0';
    header.appendChild(title);
    header.appendChild(counterEl);

    messagesEl = document.createElement('div');
    messagesEl.className = 'taf-vod-chat-messages';

    panel.appendChild(header);
    panel.appendChild(messagesEl);
    document.body.appendChild(panel);
  }

  function destroyPanel() {
    if (panel && panel.parentNode) {
      panel.parentNode.removeChild(panel);
    }
    panel = null;
    messagesEl = null;
    counterEl = null;
  }

  function findVideo() {
    const videos = document.querySelectorAll('video');
    return videos.length === 1 ? videos[0] : videos.length ? videos[0] : null;
  }

  async function fetchPage(offset) {
    const body = {
      operationName: 'VideoCommentsByOffsetOrCursor',
      variables: { videoID: currentVideoId, contentOffsetSeconds: offset },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash:
            'b70a3591ff0f4e0313d126c6a1502d79a1c02baebb288227c582044aa76adf6a'
        }
      }
    };

    const res = await fetch(twitchGraphQLEndpoint, {
      method: 'POST',
      headers: {
        'Client-ID': tvClientId,
        'Content-Type': contentTypeJson
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      throw new Error('VOD chat: HTTP ' + res.status);
    }
    const data = await res.json();
    const comments = data && data.data && data.data.video && data.data.video.comments;
    if (!comments) {
      return { edges: [], hasNextPage: false };
    }
    return {
      edges: comments.edges || [],
      hasNextPage: !!(comments.pageInfo && comments.pageInfo.hasNextPage)
    };
  }

  function appendFetched(edges) {
    const newNodes = edges.map((e) => e.node).filter((n) => n && n.message);
    if (newNodes.length === 0) return false;
    // De-dup by offset and keep sorted ascending by contentOffsetSeconds.
    const seen = new Set(state.fetched.map((n) => n.contentOffsetSeconds));
    let added = 0;
    newNodes.forEach((n) => {
      if (!seen.has(n.contentOffsetSeconds)) {
        state.fetched.push(n);
        seen.add(n.contentOffsetSeconds);
        added++;
      }
    });
    state.fetched.sort((a, b) => a.contentOffsetSeconds - b.contentOffsetSeconds);
    state.lastOffset = newNodes[newNodes.length - 1].contentOffsetSeconds;
    return added > 0;
  }

  function render() {
    if (!messagesEl || !videoEl) return;
    const now = videoEl.currentTime;

    // Messages whose offset is <= the playhead are "visible" now.
    let visible = state.fetched.filter(
      (n) => n.contentOffsetSeconds <= now + 0.5
    );

    // Trim to the most recent MAX_RENDERED visible messages.
    visible = visible.slice(-MAX_RENDERED);

    // Cheap change detection: skip the DOM rebuild when the visible set is
    // identical to the last render (avoids flicker on every poll tick).
    const key =
      visible.length +
      '|' +
      (visible.length ? visible[0].id : '') +
      '|' +
      (visible.length ? visible[visible.length - 1].id : '');
    if (key === state.renderKey) return;
    state.renderKey = key;

    const lastFetched = state.lastOffset;
    let gap = 0;
    if (lastFetched !== null && now - lastFetched > SEEK_THRESHOLD) {
      gap = now - lastFetched;
    }

    messagesEl.textContent = '';
    if (visible.length === 0 && state.started) {
      const empty = document.createElement('div');
      empty.className = 'taf-vod-chat-empty';
      empty.textContent = gap > 0 ? 'Loading chat…' : 'No chat before this point.';
      messagesEl.appendChild(empty);
    } else {
      for (const n of visible) {
        messagesEl.appendChild(buildMessageNode(n));
      }
    }
    if (counterEl) {
      counterEl.textContent = String(visible.length);
    }
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  /**
   * Fetch one page, then (recursively) fetch the next, within a per-tick
   * budget, until we're caught up to the playhead buffer. Recursion instead
   * of a loop so the await isn't "in a loop" (keeps the linter happy) while
   * still letting a few pages chain to recover quickly after a big seek.
   */
  async function fetchAhead(now, depth) {
    if (!state.hasNextPage || depth >= MAX_PAGES_PER_TICK) return;
    if (state.lastOffset !== null && state.lastOffset >= now + BUFFER_AHEAD) {
      return;
    }

    const offset = state.lastOffset === null ? 0 : state.lastOffset + 1;
    let page;
    try {
      page = await fetchPage(offset);
    } catch (err) {
      console.warn('VOD chat: fetch error', err);
      return;
    }

    const added = appendFetched(page.edges);
    state.hasNextPage = page.hasNextPage;
    if (added) {
      await fetchAhead(now, depth + 1);
    }
  }

  async function tick() {
    if (!configRead(ENABLE_VOD_CHAT)) return;

    const video = findVideo();
    if (!video) return;
    videoEl = video;

    // New/changed video resets everything.
    const m = location.pathname.match(VOD_ROUTE);
    if (!m) return;
    if (m[1] !== currentVideoId) {
      currentVideoId = m[1];
      resetState();
      if (!panel) createPanel();
    }

    const now = video.currentTime;

    // Seek detection: re-anchor. Backward past the start can't be fetched
    // (GQL only pages forward), so in that case we start from 0.
    if (state.started && state.lastSeen !== null) {
      if (Math.abs(now - state.lastSeen) > SEEK_THRESHOLD) {
        if (now < (state.lastOffset !== null ? state.lastOffset : 0) - SEEK_THRESHOLD) {
          // Seeking far back: restart from the beginning of the broadcast.
          resetState();
        }
        state.started = true;
      }
    } else {
      state.started = true;
    }
    state.lastSeen = now;

    // Ensure we have a fetch cursor near the playhead.
    if (state.lastOffset === null) {
      state.lastOffset = Math.max(0, Math.floor(now));
    }

    // Fetch ahead of the playhead (bounded per tick, single in-flight chain).
    if (!state.inFlight && state.hasNextPage) {
      state.inFlight = true;
      fetchAhead(now, 0).then(
        () => {
          state.inFlight = false;
        },
        () => {
          state.inFlight = false;
        }
      );
    }

    render();
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(tick, POLL_MS);
    tick();
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function onVodRouteChange() {
    const m = location.pathname.match(VOD_ROUTE);
    const enabled = configRead(ENABLE_VOD_CHAT);
    if (m && enabled) {
      startPolling();
    } else {
      stopPolling();
      destroyPanel();
      currentVideoId = null;
      resetState();
    }
  }

  function init() {
    configAddChangeListener(ENABLE_VOD_CHAT, onVodRouteChange);
    // Route changes within the SPA (client-side navigation) don't reload the
    // page, so poll the path too.
    setInterval(onVodRouteChange, 500);
    onVodRouteChange();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

/**
 * Force babel to interpret this file as ESM so it
 * polyfills with ESM imports instead of CommonJS.
 */
export {};
