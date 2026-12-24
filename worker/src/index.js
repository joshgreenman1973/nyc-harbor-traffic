// Cloudflare Worker: NYC Ferry's live boat positions as JSON.
//
// NYC Ferry publishes a public GTFS-realtime feed, but in a binary format and without
// the header a browser needs to read it from another site. This Worker fetches it,
// decodes the few fields the map uses and returns JSON. No API key is involved.
//
// Until December 2026 this Worker relayed aisstream.io, which shuts down on
// Dec. 31, 2026. Ship positions now go straight from Open Waters to the page.

const FEED = "https://nycferry.connexionz.net/rtt/public/utility/gtfsrealtime.aspx/vehicleposition";
const CACHE_S = 10;
const CORS = { "access-control-allow-origin": "*" };

// Minimal protobuf reader: field number -> list of raw values (numbers for
// varint/fixed32, byte arrays for nested messages and strings).
function fields(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), out = {};
  let i = 0;
  const varint = () => {
    let r = 0, m = 1, x;
    do { if (i >= b.length) throw new Error("truncated feed"); x = b[i++]; r += (x & 127) * m; m *= 128; } while (x & 128);
    return r;
  };
  while (i < b.length) {
    const tag = varint(), num = Math.floor(tag / 8), type = tag % 8;
    let val;
    if (type === 0) val = varint();
    else if (type === 5) { val = v.getFloat32(i, true); i += 4; }
    else if (type === 1) { val = v.getFloat64(i, true); i += 8; }
    else if (type === 2) { const n = varint(); if (i + n > b.length) throw new Error("truncated feed"); val = b.subarray(i, i + n); i += n; }
    else throw new Error("unexpected feed format");
    (out[num] ||= []).push(val);
  }
  return out;
}

export function decode(bytes) {
  const text = new TextDecoder(), msg = fields(bytes), head = fields(msg[1][0]), boats = [];
  for (const e of msg[2] || []) {
    const vp = fields(e)[4]; if (!vp) continue;
    const f = fields(vp[0]); if (!f[2]) continue;
    const pos = fields(f[2][0]), desc = f[8] ? fields(f[8][0]) : {};
    const str = (x) => (x ? text.decode(x[0]) : "");
    const lat = pos[1]?.[0], lon = pos[2]?.[0];
    if (!(lat > 40 && lat < 41.5 && lon > -75 && lon < -73)) continue;
    boats.push({
      id: str(desc[1]) || str(desc[2]), hull: str(desc[2]),
      lat: +lat.toFixed(5), lon: +lon.toFixed(5),
      kn: pos[5] ? +(pos[5][0] * 1.94384).toFixed(1) : null,   // feed is meters per second
      t: f[5]?.[0] || head[3]?.[0] || null,
    });
  }
  return { t: head[3]?.[0] || null, boats };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== "/ferries" || request.method !== "GET")
      return new Response("NYC Ferry live positions: GET /ferries", { status: 404, headers: CORS });
    const cache = caches.default, key = new Request(url.origin + "/ferries");
    const hit = await cache.match(key);
    if (hit) return hit;
    try {
      const r = await fetch(FEED, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`feed answered ${r.status}`);
      const res = Response.json(decode(new Uint8Array(await r.arrayBuffer())),
        { headers: { ...CORS, "cache-control": `public, max-age=${CACHE_S}` } });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch (e) {
      return Response.json({ error: `NYC Ferry feed unavailable: ${e.message}` }, { status: 502, headers: CORS });
    }
  },
};
