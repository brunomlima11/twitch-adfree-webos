/**
 * Shared third-party emote helpers (7TV + BetterTTV).
 *
 * Extracted so both the live-chat emote injection (emotes.js) and the VOD chat
 * replay (vod_chat.js) can load a channel's emote sets and render emote codes
 * without duplicating the API endpoints / URL shapes.
 *
 * NOTE: this module is used by vod_chat.js. emotes.js was left unchanged for
 * the experiment (it already works); it can be refactored to use this helper
 * as a follow-up without behavior change.
 */

const EMOTE_SIZE = '1x';
const API_7TV = 'https://7tv.io/v3';
const API_BTTV = 'https://api.betterttv.net/3/cached';

async function fetch7TVEmotes(userId) {
  const res = await fetch(`${API_7TV}/users/twitch/${userId}`);
  if (!res.ok) {
    return new Map();
  }
  const data = await res.json();
  const emotes = (data.emote_set && data.emote_set.emotes) || [];
  const m = new Map();
  emotes.forEach((emote) => {
    const url = `https:${emote.data.host.url}/${EMOTE_SIZE}.webp`;
    m.set(emote.name, url);
  });
  return m;
}

async function fetchBTTVEmotes(userId) {
  const res = await fetch(`${API_BTTV}/users/twitch/${userId}`);
  if (!res.ok) {
    return new Map();
  }
  const data = await res.json();
  const emotes = [
    ...(data.sharedEmotes || []),
    ...(data.channelEmotes || [])
  ];
  const m = new Map();
  emotes.forEach((emote) => {
    const url = `https://cdn.betterttv.net/emote/${emote.id}/${EMOTE_SIZE}.${
      emote.imageType
    }`;
    m.set(emote.code, url);
  });
  return m;
}

/**
 * Load a channel's emote set from 7TV and BTTV, returning a single combined
 * Map of emote-code -> image-url. 7TV wins over BTTV for the same code,
 * matching the priority used in emotes.js.
 */
export async function fetchChannelEmotes(userId) {
  const [m7, mb] = await Promise.all([
    fetch7TVEmotes(userId).catch(() => new Map()),
    fetchBTTVEmotes(userId).catch(() => new Map())
  ]);
  // BTTV as the base, 7TV overrides -> 7TV has priority on shared codes.
  const combined = new Map(mb);
  m7.forEach((url, code) => {
    combined.set(code, url);
  });
  return combined;
}

/**
 * Split a chat message into renderable segments so callers can build DOM
 * (or HTML) without innerHTML. Emote codes present in the map become
 * { type: 'emote', value: <url>, code }; everything else is plain text.
 */
export function tokenizeEmotes(text, emoteMap) {
  if (!text || !emoteMap || emoteMap.size === 0) {
    return [{ type: 'text', value: text || '' }];
  }
  const parts = text.split(/(\s+)/);
  const segments = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const url = emoteMap.get(part);
    if (url) {
      segments.push({ type: 'emote', value: url, code: part });
    } else {
      segments.push({ type: 'text', value: part });
    }
  }
  return segments;
}
