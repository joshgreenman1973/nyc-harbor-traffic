# Harbor Motion

A map of boat traffic across **New York Harbor and its surrounding waterways and ports**,
drawn over the working **NOAA nautical chart**.

- **Year** — a density heatmap of a full real year (2025) of NOAA Marine Cadastre AIS data,
  showing where traffic concentrates; filterable by vessel type, with counts.
- **A day** — the most recent complete day, as a scrubbable animation or a whole-day map.
- **Live** — ship positions from [Open Waters AIS](https://openwaters.io/ais/), read straight from
  the browser, with NYC Ferry's own feed filling in when few ships are reporting.

Built with [MapLibre GL](https://maplibre.org/) + [deck.gl](https://deck.gl/) over the
NOAA ENC Maritime Chart Service. See [methodology.html](methodology.html) for data sources,
the harbor bounding box, sampling, vessel-type mapping and limitations.

## Rebuilding the data

```bash
python3 -m venv .venv && .venv/bin/pip install zstandard pandas pyarrow requests
.venv/bin/python pipeline/download_filter.py 2025-01-01 2025-12-31   # filter to the harbor
.venv/bin/python pipeline/build_heat.py        # year density grid  -> data/web/heat.json
.venv/bin/python pipeline/add_counts.py        # per-type counts    -> manifest.json
.venv/bin/python pipeline/build_day.py         # latest complete day -> data/web/day.json
```

## Live feeds

No API keys. `app.js` polls Open Waters once a minute (its harbor positions arrive in batches about five minutes apart) and the ferry feed every 20 seconds. `worker/` is a small Cloudflare Worker that
turns NYC Ferry's binary feed into JSON at `/ferries` (deploy: `cd worker && npx wrangler deploy`).

aisstream.io, the original source, shuts down on Dec. 31, 2026. AISHub, which supplies nearly all of Open
Waters' harbor positions, leaves it on Jan. 1, 2027. On Dec. 24, 2026, Open Waters' volunteer receivers
heard only buoys inside the harbor box, so expect ferries only from January until a receiver covers the
harbor. Any new Open Waters receiver near the harbor shows up here with no code change.

## Recorder (paused)

`recorder/loop.mjs` logged vessels from the old relay to the `data` branch every 15 minutes. It is paused
(the workflow is disabled) because its source is closing and AISHub's terms bar republishing positions.
The site never read those files.

*Not for navigation.* Chart: NOAA ENC®. Tracks: AIS.
