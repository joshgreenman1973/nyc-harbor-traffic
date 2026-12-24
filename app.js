/* Harbor Motion — New York Harbor boat traffic on the working NOAA nautical chart.
   Year  — a static density map of a full year (2025): every transit, by type, filterable, counted.
   A day — the most recent complete day: animate the crossings, or see the whole day at once.
   Live  — positions from Open Waters AIS, with NYC Ferry's own feed as the fallback. */

// ---- Config -------------------------------------------------------------
// Ship positions: Open Waters' public API, read straight from the browser (no key).
const AIS_URL = "https://ais.openwaters.io/v1/vessels?bbox=40.45,-74.28,40.92,-73.70&max_age=15m";
// NYC Ferry's official feed, turned into JSON by worker/ (no key).
const FERRY_URL = "https://nyc-harbor-ais-relay.josh-greenman.workers.dev/ferries";
const LIVE_POLL_MS = 20000;
const AIS_EVERY = 3;   // ship positions arrive in batches minutes apart, so ask on every third poll
// AISHub, which supplies nearly all ship positions here, leaves Open Waters on Jan. 1,
// 2027. When fewer than this many ferries and passenger boats arrive by AIS, the
// ferry feed fills in, and the page says so.
const MIN_AIS_PASSENGER = 10;
const DATA = "data/web/";
const ENC_WMS = "https://gis.charttools.noaa.gov/arcgis/rest/services/MCS/ENCOnline/MapServer/exts/MaritimeChartService/WMSServer";
const ENC_TILES = ENC_WMS +
  "?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&FORMAT=image/png&TRANSPARENT=true" +
  "&LAYERS=0,1,2,3,4,5,6,7,8,9,10,11,12&STYLES=&CRS=EPSG:3857&WIDTH=256&HEIGHT=256&BBOX={bbox-epsg-3857}";

const PALETTE = {
  passenger: [198, 58, 92], cargo: [203, 116, 50], tanker: [168, 52, 52],
  tug: [58, 120, 78], pleasure: [122, 90, 170], fishing: [196, 156, 54], other: [92, 107, 122],
};
const LABELS = {
  passenger: "Ferries / passenger", cargo: "Cargo", tanker: "Tankers",
  tug: "Tugs & barges", pleasure: "Sailing / pleasure", fishing: "Fishing", other: "Other",
};
function categoryFor(t) {
  t = parseInt(t, 10);
  if (t >= 60 && t <= 69) return "passenger";
  if (t >= 70 && t <= 79) return "cargo";
  if (t >= 80 && t <= 89) return "tanker";
  if (t === 31 || t === 32 || t === 52) return "tug";
  if (t === 36 || t === 37) return "pleasure";
  if (t === 30) return "fishing";
  return "other";
}

// ---- State --------------------------------------------------------------
let manifest = null, heat = null;
let dayData = null, dayLoaded = false;
const active = new Set();
let mode = "";   // set by setMode() once data is ready; 'A day' is the default
let playing = true, dayStatic = false, dayTime = 0, lastFrame = 0;
let dayLoopSec = 60;   // seconds to play one full day (set by the speed control)
let liveStart = 0, vessels = null, liveTimer = null;
const live = new Map();
const RADAR_WINDOW = 2 * 3600;   // seconds of wake to keep (fading radar echo)
async function loadVessels() {   // MMSI -> [catIdx, name] from the 2025 archive
  if (vessels) return;
  try { vessels = await (await fetch(DATA + "vessels.json")).json(); }
  catch (e) { console.warn("vessel lookup load failed", e); vessels = {}; }
}

const $ = (id) => document.getElementById(id);
const statusEl = $("status"), statusText = $("status-text");
const showStatus = (t) => { statusText.innerHTML = t; statusEl.classList.add("show"); };
const hideStatus = () => statusEl.classList.remove("show");
const colorFor = (cat) => PALETTE[cat] || PALETTE.other;
const CATS = () => manifest.categories;
const fmt = (n) => n.toLocaleString("en-US");

// ---- Map ----------------------------------------------------------------
const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: { enc: { type: "raster", tiles: [ENC_TILES], tileSize: 256, attribution: "Chart: NOAA ENC®" } },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#e8dab9" } },
      // slightly muted so the vessel layer wins the colour hierarchy over the chart's magenta
      { id: "enc", type: "raster", source: "enc", paint: { "raster-opacity": 0.88 } },
    ],
  },
  center: [-73.97, 40.655], zoom: 10,
  attributionControl: false, minZoom: 9.9, maxZoom: 15, dragRotate: false,
});
map.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-left");
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-left");
const overlay = new deck.MapboxOverlay({ interleaved: true, layers: [] });
map.addControl(overlay);

const tooltip = $("tooltip");
function setTooltip(x, y, html) {
  if (!html) { tooltip.style.display = "none"; return; }
  tooltip.innerHTML = html; tooltip.style.display = "block";
  tooltip.style.left = (x + 14) + "px"; tooltip.style.top = (y + 14) + "px";
}

function addGraticule() {
  const lines = [];
  for (let lon = -74.3; lon <= -73.6; lon += 0.05) lines.push([[lon, 40.45], [lon, 40.95]]);
  for (let lat = 40.45; lat <= 40.95; lat += 0.05) lines.push([[-74.35, lat], [-73.6, lat]]);
  map.addSource("grat", { type: "geojson",
    data: { type: "Feature", geometry: { type: "MultiLineString", coordinates: lines } } });
  map.addLayer({ id: "grat", type: "line", source: "grat",
    paint: { "line-color": "#14304a", "line-opacity": 0.04, "line-width": 0.35, "line-dasharray": [1, 7] } });
}

// ---- Data ---------------------------------------------------------------
async function loadData() {
  showStatus('<span class="spin"></span>Charting the harbor…');
  manifest = await (await fetch(DATA + "manifest.json")).json();
  manifest.categories.forEach((c) => active.add(c));
  buildLegend();
  hideStatus();
  lastFrame = performance.now();
  requestAnimationFrame(tick);
  setMode("day");   // 'A day' is the default view (most recent complete day)
  // background-load the year heatmap so Year is instant when opened
  fetch(DATA + "heat.json").then((r) => r.json())
    .then((h) => { heat = h; if (mode === "year") renderStatic(); })
    .catch((e) => console.warn("heat load failed", e));
}
async function ensureDay() {
  if (dayLoaded) return;
  showStatus('<span class="spin"></span>Loading the day…');
  try { dayData = await (await fetch(DATA + "day.json")).json(); dayLoaded = true; }
  catch (e) { console.warn("day load failed", e); }
  hideStatus();
  if (mode === "day" && dayData) { dayTime = dayData.tMin; setDayNote(); updateCounts(); updateDayClock(); renderStatic(); }
}

// ---- Legend with counts -------------------------------------------------
function buildLegend() {
  const el = $("legend"); el.innerHTML = "";
  manifest.categories.forEach((c) => {
    const col = colorFor(c);
    const chip = document.createElement("div");
    chip.className = "chip"; chip.dataset.cat = c;
    chip.innerHTML = `<span class="dot" style="background:rgb(${col})"></span>${LABELS[c] || c}<span class="cnt"></span>`;
    chip.onclick = () => {
      if (active.has(c)) { active.delete(c); chip.classList.add("off"); }
      else { active.add(c); chip.classList.remove("off"); }
      renderStatic();
    };
    el.appendChild(chip);
  });
  updateCounts();
}
function liveCounts() {
  const now = Date.now() / 1000, c = {};
  CATS().forEach((cat) => (c[cat] = { vessels: 0 }));
  for (const v of live.values()) if (v.lon != null && now - (v.last || 0) < 900) (c[v.cat] || c.other).vessels++;
  return c;
}
function updateCounts() {
  const src = mode === "day" ? (dayData && dayData.counts)
    : mode === "year" ? manifest.counts
      : mode === "live" ? liveCounts() : null;
  document.querySelectorAll("#legend .chip").forEach((chip) => {
    const c = chip.dataset.cat;
    chip.querySelector(".cnt").textContent = src && src[c] ? fmt(src[c].vessels) : "";
  });
}

// ---- Layers -------------------------------------------------------------
function densityPaths(id, data, opacity, width) {
  return new deck.PathLayer({
    id, data, getPath: (d) => d.p, getColor: (d) => colorFor(CATS()[d.c]),
    widthMinPixels: width, opacity, capRounded: true, jointRounded: true,
    parameters: { depthTest: false }, updateTriggers: { getColor: [...active].join() },
  });
}
// Year = density heatmap of where traffic concentrates over the whole year.
const HEAT_RANGE = [
  [255, 247, 188], [254, 217, 118], [254, 153, 41],
  [236, 112, 20], [204, 56, 30], [153, 18, 38],
];
function yearLayers() {
  if (!heat) return [];
  const res = heat.res, lon0 = heat.lon0, lat0 = heat.lat0;
  const idx = [...active].map((c) => heat.cats.indexOf(c)).filter((i) => i >= 0);
  const pts = [];
  for (const cell of heat.cells) {
    let w = 0; for (const i of idx) w += cell[2 + i];
    if (w > 0) pts.push({ pos: [lon0 + (cell[0] + 0.5) * res, lat0 + (cell[1] + 0.5) * res], w });
  }
  return [new deck.HeatmapLayer({
    id: "year-heat", data: pts, getPosition: (d) => d.pos, getWeight: (d) => d.w,
    aggregation: "SUM", radiusPixels: 11, intensity: 1.6, threshold: 0.06,
    colorRange: HEAT_RANGE, parameters: { depthTest: false },
  })];
}
function dayAnimLayers() {
  const data = dayData.trips.filter((d) => active.has(CATS()[d.c]));
  const rate = (dayData.tMax - dayData.tMin) / dayLoopSec;
  const heads = [];
  for (const d of data) {
    const ts = d.t;
    if (dayTime < ts[0] || dayTime > ts[ts.length - 1]) continue;
    let i = 1; while (i < ts.length && ts[i] < dayTime) i++;
    const a = d.p[i - 1], b = d.p[i] || a;
    const f = ts[i] === ts[i - 1] ? 0 : (dayTime - ts[i - 1]) / (ts[i] - ts[i - 1]);
    heads.push({ c: d.c, pos: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f] });
  }
  return [
    new deck.TripsLayer({
      id: "day-anim", data, getPath: (d) => d.p, getTimestamps: (d) => d.t,
      getColor: (d) => colorFor(CATS()[d.c]), opacity: 0.9, widthMinPixels: 2.4,
      jointRounded: true, capRounded: true, trailLength: rate * 1.6, currentTime: dayTime,
      fadeTrail: true, parameters: { depthTest: false },
    }),
    new deck.ScatterplotLayer({
      id: "day-heads", data: heads, getPosition: (d) => d.pos,
      getFillColor: (d) => colorFor(CATS()[d.c]), getLineColor: [40, 32, 20, 200],
      lineWidthMinPixels: 0.8, stroked: true, radiusMinPixels: 2.5, radiusMaxPixels: 6, getRadius: 60,
      parameters: { depthTest: false }, updateTriggers: { getFillColor: [...active].join() },
    }),
  ];
}
function dayStaticLayers() {
  const data = dayData.trips.filter((d) => active.has(CATS()[d.c]));
  return [densityPaths("day-static", data, 0.5, 1.4)];
}
function liveLayers() {
  const now = Date.now() / 1000;
  const all = [...live.values()].filter((v) => active.has(v.cat));
  // wakes: every vessel with a recent track, fading over the radar window
  const trails = all.filter((v) => v.trail.length > 1)
    .map((v) => ({ c: CATS().indexOf(v.cat), p: v.trail.map((q) => [q[0], q[1]]), t: v.trail.map((q) => q[2]) }));
  // bright heads: vessels that pinged in the last ~15 min
  const dots = all.filter((v) => v.lon != null && now - (v.last || 0) < 900);
  return [
    // soft glow underlay
    new deck.TripsLayer({ id: "radar-glow", data: trails, getPath: (d) => d.p, getTimestamps: (d) => d.t,
      getColor: (d) => colorFor(CATS()[d.c]), opacity: 0.22, widthMinPixels: 6,
      capRounded: true, jointRounded: true, trailLength: RADAR_WINDOW, currentTime: now, fadeTrail: true,
      parameters: { depthTest: false } }),
    // the wake itself
    new deck.TripsLayer({ id: "radar-wake", data: trails, getPath: (d) => d.p, getTimestamps: (d) => d.t,
      getColor: (d) => colorFor(CATS()[d.c]), opacity: 0.85, widthMinPixels: 1.8,
      capRounded: true, jointRounded: true, trailLength: RADAR_WINDOW, currentTime: now, fadeTrail: true,
      parameters: { depthTest: false } }),
    // halo so each vessel is easy to spot on the busy chart
    new deck.ScatterplotLayer({ id: "live-halo", data: dots, getPosition: (d) => [d.lon, d.lat],
      getFillColor: (d) => { const c = colorFor(d.cat); return [c[0], c[1], c[2], 55]; },
      stroked: false, getRadius: 250, radiusMinPixels: 12, radiusMaxPixels: 30,
      parameters: { depthTest: false }, updateTriggers: { getFillColor: [...active].join() } }),
    new deck.ScatterplotLayer({ id: "live-dots", data: dots, getPosition: (d) => [d.lon, d.lat],
      getFillColor: (d) => colorFor(d.cat), getLineColor: [18, 28, 44, 235], lineWidthMinPixels: 1.4, stroked: true,
      getRadius: (d) => (d.cat === "cargo" || d.cat === "tanker" ? 170 : 110), radiusMinPixels: 5.5, radiusMaxPixels: 17,
      pickable: true, parameters: { depthTest: false }, updateTriggers: { getFillColor: [...active].join() } }),
  ];
}

// ---- Rendering ----------------------------------------------------------
// Static modes (year, day-static) render on demand; animated modes per frame.
function renderStatic() {
  if (mode === "year") overlay.setProps({ layers: yearLayers() });
  else if (mode === "day" && dayData && dayStatic) overlay.setProps({ layers: dayStaticLayers() });
}
function tick(now) {
  const dt = Math.min((now - lastFrame) / 1000, 0.1); lastFrame = now;
  if (mode === "day" && dayData && !dayStatic) {
    if (playing) {
      const rate = (dayData.tMax - dayData.tMin) / dayLoopSec;
      dayTime += rate * dt;
      if (dayTime > dayData.tMax) dayTime = dayData.tMin;
      $("timeline").value = Math.round((dayTime - dayData.tMin) / (dayData.tMax - dayData.tMin) * 1000);
      updateDayClock();
    }
    overlay.setProps({ layers: dayAnimLayers() });
  } else if (mode === "live") {
    overlay.setProps({ layers: liveLayers() });
  }
  requestAnimationFrame(tick);
}

// ---- Labels -------------------------------------------------------------
function setYearLabel() {
  $("date").textContent = "2025";
  const tot = manifest.counts && manifest.counts._total;
  $("season").textContent = tot ? `${fmt(tot.vessels)} vessels · ${fmt(tot.transits)} vessel-days` : "by vessel type";
}
function setDayNote() {
  // Compute the real lag so the note can't claim a wrong duration.
  const lagDays = Math.max(0, Math.round((Date.now() / 1000 - dayData.tMin) / 86400));
  let lag;
  if (lagDays <= 24) lag = `about ${lagDays} days`;
  else if (lagDays < 75) lag = "a few weeks";
  else lag = `about ${Math.round(lagDays / 30)} months`;
  $("daynote").textContent = `· latest day in the public NOAA AIS archive (it runs ${lag} behind)`;
}
function updateDayClock() {
  const d0 = new Date(dayData.tMin * 1000);
  $("date").textContent = d0.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });
  if (dayStatic) { $("daytime").textContent = "whole day"; return; }
  const d = new Date(dayTime * 1000);
  $("daytime").textContent = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });
}

// ---- Controls -----------------------------------------------------------
// Intro card: dismissible, and auto-dims once the user starts exploring the map
// (so it stops occluding the harbor) — hovering brings it back.
$("title-close").onclick = () => $("title").classList.add("hidden");
let titleDimmed = false;
const dimTitle = () => { if (!titleDimmed) { titleDimmed = true; $("title").classList.add("dim"); } };
map.on("dragstart", dimTitle); map.on("zoomstart", dimTitle);

$("play").onclick = () => { playing = !playing; $("play").textContent = playing ? "❚❚" : "▶"; };
$("timeline").oninput = (e) => {
  if (mode !== "day" || !dayData) return;
  dayTime = dayData.tMin + (e.target.value / 1000) * (dayData.tMax - dayData.tMin);
  updateDayClock();
  if (dayStatic) renderStatic();
};
$("speed").onchange = (e) => { dayLoopSec = +e.target.value; };
$("daytoggle").onclick = () => {
  dayStatic = !dayStatic;
  $("daytoggle").classList.toggle("on", dayStatic);
  $("daytoggle").innerHTML = dayStatic ? "▶ Animate" : "▦ Whole&nbsp;day";
  const vis = (el, on) => (el.style.display = on ? "" : "none");
  vis($("play"), !dayStatic); vis($("tl-wrap"), !dayStatic); vis($("speed"), !dayStatic);
  updateDayClock();
  renderStatic();
};

// ---- Mode switching -----------------------------------------------------
$("mode-year").onclick = () => setMode("year");
$("mode-day").onclick = () => setMode("day");
$("mode-live").onclick = () => setMode("live");
function setMode(m) {
  if (m === mode) return;
  mode = m;
  $("mode-year").classList.toggle("active", m === "year");
  $("mode-day").classList.toggle("active", m === "day");
  $("mode-live").classList.toggle("active", m === "live");
  const vis = (el, on) => (el.style.display = on ? "" : "none");
  vis($("date"), m !== "live");
  vis($("season"), m === "year");
  vis($("daytime"), m === "day");
  vis($("daynote"), m === "day");
  vis($("live-count"), m === "live");
  // Leaving live hides the outage note immediately; the live poll re-shows it
  // if the feed is still silent.
  if (m !== "live") vis($("liveoutage-row"), false);
  vis($("livecredit-row"), m === "live");
  vis($("daytoggle"), m === "day");
  vis($("speed"), m === "day" && !dayStatic);
  vis($("play"), m === "day" && !dayStatic);
  vis($("tl-wrap"), m === "day" && !dayStatic);
  // soft fade so switching modes isn't an abrupt swap
  const p = $("panel"); p.style.opacity = "0.35"; setTimeout(() => { p.style.opacity = "1"; }, 170);
  if (m !== "live" && liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  updateCounts();
  overlay.setProps({ layers: [] });
  if (m === "year") { setYearLabel(); renderStatic(); }
  else if (m === "day") {
    ensureDay().then(() => { if (dayData) { dayTime = dayData.tMin; setDayNote(); updateDayClock(); updateCounts(); renderStatic(); } });
  }
  else if (m === "live") { connectLive(); showToast("Ship positions arrive in batches about every five minutes. Leave this open and wakes build up behind them."); }
}
function showToast(msg, ms = 11000) {
  const el = $("toast"); el.textContent = msg; el.classList.add("show");
  clearTimeout(showToast._t); showToast._t = setTimeout(() => el.classList.remove("show"), ms);
}

// ---- Live positions -----------------------------------------------------
async function getJSON(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), cache: "no-store" });
  if (!r.ok) throw new Error(`${new URL(url).host}: HTTP ${r.status}`);
  return r.json();
}
function moveTo(v, lon, lat, t) {
  if (v.last && t <= v.last) return;   // the same report again, or an older one
  v.lon = lon; v.lat = lat; v.last = t;
  v.trail.push([lon, lat, t]);
}
function addShips(geo) {
  let n = 0;
  for (const f of geo.features || []) {
    const p = f.properties || {};
    if (p.kind !== "vessel" || !f.geometry) continue;   // skip buoys and shore stations
    const t = Date.parse(p.seen) / 1000, [lon, lat] = f.geometry.coordinates;
    if (!t) continue;
    let v = live.get(p.mmsi);
    if (!v) { v = { cat: "other", name: "", trail: [], __mmsi: p.mmsi }; live.set(p.mmsi, v); }
    const known = vessels && vessels[p.mmsi];   // 2025 archive fills blanks in the live report
    v.cat = p.type ? categoryFor(p.type) : (known && CATS()[known[0]]) || "other";
    v.name = p.name || (known && known[1]) || v.name;
    v.sog = p.sog; v.cog = p.cog; v.nav = p.nav_status;
    v.dest = p.destination; v.length = p.length; v.width = p.beam; v.draught = p.draught;
    moveTo(v, lon, lat, t);
    n++;
  }
  return n;
}
function addFerries(feed) {
  const now = Date.now() / 1000;
  const others = [...live.values()].filter((v) => !v.ferry && v.cat === "passenger" && now - v.last < 300);
  for (const b of feed.boats || []) {
    if (!b.t) continue;
    // The same boat may also be reporting by AIS: skip it if one is within ~300 m.
    if (others.some((v) => Math.hypot((v.lon - b.lon) * 84300, (v.lat - b.lat) * 111200) < 300)) continue;
    const key = "ferry-" + b.id;
    let v = live.get(key);
    if (!v) { v = { cat: "passenger", ferry: true, name: `NYC Ferry ${b.hull}`.trim(), trail: [] }; live.set(key, v); }
    v.sog = b.kn;
    moveTo(v, b.lon, b.lat, b.t);
  }
}
function connectLive() {
  $("live-count").textContent = "connecting…";
  if (!liveStart) liveStart = Date.now();
  if (liveTimer) clearInterval(liveTimer);
  let busy = false, polls = 0;
  const timer = liveTimer = setInterval(poll, LIVE_POLL_MS);
  poll();
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      await loadVessels();
      const [ais, ferry] = await Promise.allSettled([polls++ % AIS_EVERY ? null : getJSON(AIS_URL), getJSON(FERRY_URL)]);
      if (timer !== liveTimer) return;   // left Live, or reopened it, while waiting
      if (ais.status === "fulfilled") { if (ais.value) addShips(ais.value); } else console.warn("ship feed:", ais.reason);
      if (ferry.status === "rejected") console.warn("ferry feed:", ferry.reason);
      const now = Date.now() / 1000, fresh = (v) => now - (v.last || 0) < 900;
      const aisNow = [...live.values()].filter((v) => !v.ferry && fresh(v));
      if (aisNow.filter((v) => v.cat === "passenger").length >= MIN_AIS_PASSENGER) {
        for (const [k, v] of live) if (v.ferry) live.delete(k);
      } else if (ferry.status === "fulfilled") addFerries(ferry.value);
      const cut = now - RADAR_WINDOW;
      for (const [k, v] of live) {
        while (v.trail.length && v.trail[0][2] < cut) v.trail.shift();
        if (!v.trail.length) live.delete(k);
      }
      showLiveStatus(aisNow.length, [...live.values()].filter((v) => v.ferry && fresh(v)).length);
      updateCounts();
    } finally { busy = false; }
  }
}
function showLiveStatus(ships, ferries) {
  const since = new Date(liveStart).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });
  const total = ships + ferries, count = $("live-count");
  // New York Harbor is never empty, so zero means the feeds are down, not still water.
  if (!total) count.textContent = "live feeds unavailable right now";
  else if (!ships) count.textContent = `${ferries} NYC Ferry boat${ferries === 1 ? "" : "s"} now · tracking since ${since}`;
  else count.textContent = `${total} vessel${total === 1 ? "" : "s"} now · tracking since ${since}`;
  const closed = Date.now() >= Date.parse("2027-01-01T05:00:00Z");
  const archive = "The “A day” and “Year” views draw on the National Oceanic and Atmospheric Administration archive and aren’t affected.";
  let note = "";
  if (!total) note = `No position reports are arriving. This view retries every ${LIVE_POLL_MS / 1000} seconds. ${archive}`;
  else if (ferries) note = (closed
    ? "Mostly NYC Ferry boats for now. The free networks that tracked every large ship here stopped sharing positions publicly at the end of 2026. "
    : "Few ship reports are arriving, so NYC Ferry’s own feed is filling in. ") + archive;
  $("liveoutage").textContent = note;
  $("liveoutage-row").style.display = note ? "" : "none";
}

// ---- Hover tooltip ------------------------------------------------------
const NAV = {
  0: "Under way", 1: "At anchor", 2: "Not under command", 3: "Restricted manoeuvrability",
  4: "Constrained by draught", 5: "Moored", 6: "Aground", 7: "Fishing", 8: "Under way (sailing)",
};
const ago = (sec) => { const s = Math.max(0, Math.round(Date.now() / 1000 - sec));
  return s < 90 ? `${s}s ago` : `${Math.round(s / 60)} min ago`; };
overlay.setProps({
  onHover: (info) => {
    if (mode === "live" && info.object && info.layer && info.layer.id === "live-dots") {
      const v = info.object, L = [];
      L.push(`<div class="nm">${v.name || "Unknown vessel"}</div>`);
      L.push(`<div class="meta">${LABELS[v.cat] || v.cat}${v.nav != null && NAV[v.nav] ? " · " + NAV[v.nav] : ""}</div>`);
      const mv = [];
      if (v.sog != null) mv.push(`${v.sog.toFixed(1)} kn`);
      if (v.cog != null && v.sog > 0.5) mv.push(`course ${Math.round(v.cog)}°`);
      if (mv.length) L.push(`<div class="meta">${mv.join(" · ")}</div>`);
      if (v.dest) L.push(`<div class="meta">→ ${v.dest}</div>`);
      if (v.length) L.push(`<div class="meta">${v.length}×${v.width} m${v.draught ? " · " + v.draught + " m draught" : ""}</div>`);
      L.push(`<div class="meta">seen ${ago(v.last)} · ${v.ferry ? "NYC Ferry feed" : `MMSI ${v.__mmsi || ""}`}</div>`);
      setTooltip(info.x, info.y, L.join(""));
    } else setTooltip(0, 0, null);
  },
});

// ---- Compass rose ticks -------------------------------------------------
(function compassTicks() {
  const g = document.getElementById("ticks"); if (!g) return;
  const NS = "http://www.w3.org/2000/svg";
  for (let deg = 0; deg < 360; deg += 5) {
    const major = deg % 30 === 0, len = major ? 10 : 5, r = 92, rad = deg * Math.PI / 180;
    const ln = document.createElementNS(NS, "line");
    ln.setAttribute("x1", 100 + r * Math.sin(rad)); ln.setAttribute("y1", 100 - r * Math.cos(rad));
    ln.setAttribute("x2", 100 + (r - len) * Math.sin(rad)); ln.setAttribute("y2", 100 - (r - len) * Math.cos(rad));
    ln.setAttribute("stroke-width", major ? 1.4 : 0.7); g.appendChild(ln);
  }
})();

// ---- Stats panel ("by the numbers") -------------------------------------
let stats = null;
async function ensureStats() {
  if (stats) return;
  try { stats = await (await fetch(DATA + "stats.json")).json(); }
  catch (e) { console.warn("stats load failed", e); }
}
const kfmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : "" + n);
function renderStats() {
  const s = stats, cats = manifest.categories, C = (c) => `rgb(${colorFor(c)})`;
  const maxM = Math.max(...s.byMonth.map((m) => m.vessels));
  const MW = 640, MH = 156, base = MH - 20, top = 14, bw = MW / 12;
  let bars = "";
  s.byMonth.forEach((m, i) => {
    let y = base; const x = i * bw + bw * 0.16, w = bw * 0.68;
    cats.forEach((cat) => {
      const v = m.byCat[cat] || 0, h = (v / maxM) * (base - top);
      if (h > 0.5) { y -= h; bars += `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${C(cat)}" opacity="0.92"/>`; }
    });
    bars += `<text x="${i * bw + bw / 2}" y="${MH - 5}" text-anchor="middle" font-size="10" fill="#3f5e7d" font-family="IBM Plex Mono">${m.m[0]}</text>`;
    bars += `<text x="${i * bw + bw / 2}" y="${y - 3}" text-anchor="middle" font-size="9" fill="#14304a" font-family="IBM Plex Mono">${kfmt(m.vessels)}</text>`;
  });
  const monthly = `<svg viewBox="0 0 ${MW} ${MH}" width="100%" style="display:block">${bars}</svg>`;
  const maxC = Math.max(...s.byCategory.map((c) => c.vessels));
  const fleet = s.byCategory.slice().sort((a, b) => b.vessels - a.vessels).map((c) =>
    `<div class="srow"><span class="slab"><span class="sdot" style="background:${C(c.cat)}"></span>${LABELS[c.cat] || c.cat}</span>
     <span class="sbar"><span style="width:${(c.vessels / maxC * 100).toFixed(1)}%;background:${C(c.cat)}"></span></span>
     <span class="sval">${fmt(c.vessels)}</span></div>`).join("");
  const maxO = Math.max(...s.origins.map((o) => o.vesselDays));
  const orig = s.origins.map((o) =>
    `<div class="srow"><span class="slab">${o.gateway}</span>
     <span class="sbar"><span style="width:${(o.vesselDays / maxO * 100).toFixed(1)}%;background:#1b3a5b"></span></span>
     <span class="sval">${fmt(o.vesselDays)}</span></div>`).join("");
  $("stats-body").innerHTML = `
    <h2 class="sh1">New York Harbor by the numbers · ${s.year}</h2>
    <p class="ssub">${fmt(s.totalVessels)} distinct vessels broadcast AIS in the harbor over the year.</p>
    <h3 class="sh2">Traffic by month <span>— distinct vessels, stacked by type</span></h3>
    ${monthly}
    <div class="scols">
      <div><h3 class="sh2">Fleet composition</h3>${fleet}</div>
      <div><h3 class="sh2">Where vessels come from</h3>${orig}
        <p class="snote">Each vessel's first position of the day, by gateway — most traffic begins at a berth inside the harbor.</p></div>
    </div>
    <h3 class="sh2">Seasonal notes</h3>
    <ul class="sfacts">${s.facts.map((f) => `<li>${f}</li>`).join("")}</ul>
    <p class="snote">Source: NOAA Marine Cadastre AIS, 2025. Small craft without transponders are undercounted — see the methodology page.</p>`;
}
$("stats-btn").onclick = async () => { await ensureStats(); if (stats) { renderStats(); $("stats-panel").classList.remove("hidden"); } };
$("stats-close").onclick = () => $("stats-panel").classList.add("hidden");
$("stats-panel").onclick = (e) => { if (e.target.id === "stats-panel") $("stats-panel").classList.add("hidden"); };

// ---- Go -----------------------------------------------------------------
map.on("load", () => { try { addGraticule(); } catch (e) { console.warn("graticule", e); } map.resize(); });
// Default controls are hidden until setMode() configures them for 'A day'.
$("season").style.display = "none"; $("live-count").style.display = "none";
loadData();
