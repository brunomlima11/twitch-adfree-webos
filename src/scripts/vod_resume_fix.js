// Fixes the "Assistir de novo?" loop on VODs.
//
// The TV player starts a VOD at video.self.viewingHistory.position (the
// resume point saved on the account). If that point is at or past the end
// (e.g. saved after a failed load jumped to the end: position 14828 on a
// 14811 s VOD), the player starts past the end, fires "ended" right away and
// "Watch again" reloads from the same saved point, looping forever.
//
// Rewrite the GQL responses so a resume point within END_MARGIN_S of the end
// becomes 0 (start from the beginning), like the web player does.

const END_MARGIN_S = 30;

function fix(node, depth) {
  if (!node || typeof node !== 'object' || depth > 12) return false;
  let changed = false;
  if (Array.isArray(node)) {
    for (const n of node) changed = fix(n, depth + 1) || changed;
    return changed;
  }
  const len = node.lengthSeconds;
  const vh = node.self && node.self.viewingHistory;
  if (vh && typeof vh.position === 'number' && typeof len === 'number' && len > 0) {
    if (vh.position >= len - END_MARGIN_S) {
      console.log('[taf] resume at end reset', node.id, vh.position, '/', len);
      vh.position = 0;
      changed = true;
    }
  }
  for (const k in node) {
    const v = node[k];
    if (v && typeof v === 'object') changed = fix(v, depth + 1) || changed;
  }
  return changed;
}

(function hookFetch() {
  const orig = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input && input.url;
    const p = orig.apply(this, arguments);
    if (!url || String(url).indexOf('gql.twitch.tv') === -1) return p;
    return p.then(async (res) => {
      try {
        const text = await res.clone().text();
        if (text.indexOf('viewingHistory') === -1) return res;
        const data = JSON.parse(text);
        if (!fix(data, 0)) return res;
        return new Response(JSON.stringify(data), {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers
        });
      } catch (e) {
        return res;
      }
    });
  };
})();

export {};
