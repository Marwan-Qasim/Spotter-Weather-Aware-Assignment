# Weather-Aware Truck Routing

A full-stack route planner that compares driving options using forecast weather, truck load weight, and estimated checkpoint arrival times. Select a quick preset or enter a trip; the app scores weather risk along each route and highlights the safest available option.

## Contents

- [Features](#features)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Environment configuration](#environment-configuration)
- [API](#api)
- [Risk classification](#risk-classification)
- [Route recommendation](#route-recommendation)
- [Testing and checks](#testing-and-checks)
- [Deployment](#deployment)
- [Assumptions and limitations](#assumptions-and-limitations)
- [Project structure](#project-structure)

## Features

- Compare up to three distinct driving routes, with OSRM fallback and alternate waypoints when available.
- Presets for Los Angeles → Las Vegas, Chicago → Indianapolis, and Dallas → Houston.
- Sample wind, rain/showers, and snowfall every 10, 25, or 50 miles.
- Evaluate checkpoint weather at the truck's estimated arrival time.
- Apply load weight to the wind risk rules and summarize risk miles by route.
- Rank routes by safety first, then average risk and travel time.
- View all route lines and checkpoints on an interactive MapLibre map, with risk details in checkpoint popups.
- Shift the checkpoint forecast from planned ETAs up to 48 hours later.
- Use a white and light-green interface with a grayscale map.

## Tech stack

| Layer | Technology |
|---|---|
| Backend | Python 3.9+, Django 4.2, Django REST Framework |
| Frontend | React 19, Vite, Tailwind CSS |
| Maps | MapLibre GL JS; OpenFreeMap style with OpenStreetMap raster fallback |
| Routing | OpenRouteService HGV profile when configured; OSRM fallback |
| Weather | Open-Meteo Forecast API; no key required |
| Geocoding | Nominatim / OpenStreetMap; no key required |

## Architecture

```text
React + MapLibre (Vite)
        │ /api proxy
        ▼
Django REST API
  ├─ Nominatim: geocode origin and destination
  ├─ OpenRouteService / OSRM: route geometry and duration
  ├─ Haversine interpolation: route checkpoints and estimated arrival times
  └─ Open-Meteo: checkpoint forecasts → risk miles → recommendation
```

Trip analysis geocodes both locations, obtains available route alternatives, samples every route at the chosen interval, requests forecast weather for each checkpoint ETA, applies the risk and load rules, then sorts the route summaries. The forecast slider re-queries checkpoint weather for the planned ETAs shifted by the selected number of hours.

## Getting started

Prerequisites: Python 3.9+, Node.js 18+, and internet access for routing, weather, geocoding, and map tiles.

### Backend

In PowerShell:

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
python manage.py check
python manage.py runserver 8001
```

In macOS/Linux, use `source .venv/bin/activate` and `test -f .env || cp .env.example .env` in place of the PowerShell activation and copy commands.

### Frontend

Open a second terminal:

```powershell
cd frontend
npm install
npm run dev
```

Open the URL printed by Vite (normally <http://localhost:5173>). Vite proxies `/api` to Django at `http://127.0.0.1:8001`. If Vite selects another frontend port, the proxy still works.

## Environment configuration

The backend reads `backend/.env` when Django starts. A local `.env` is ignored by Git; `backend/.env.example` is the safe template to copy for a fresh checkout.

| Variable | Purpose |
|---|---|
| `DJANGO_SECRET_KEY` | Django signing key; use a unique secret for deployment. |
| `DJANGO_DEBUG` | Set `false` in production. |
| `DJANGO_ALLOWED_HOSTS` | Comma-separated Django hostnames. |
| `CORS_ALLOWED_ORIGINS` | Comma-separated browser origins allowed to call the API directly. |
| `ORS_API_KEY` | Optional OpenRouteService key. Leave blank to use OSRM. |

Open-Meteo and Nominatim do not require API keys. In development, the Vite proxy avoids browser CORS requests. Production builds use `frontend/.env.production` for the API URL; set `VITE_API_URL` in the frontend host's build environment to override it and add the frontend origin to the backend's `CORS_ALLOWED_ORIGINS`.

## API

All endpoints are rooted at `/api/` and use JSON.

### `GET /api/health/`

Returns `{"status":"ok"}` when Django is running.

### `POST /api/plan/`

Plans and scores a trip.

```json
{
  "origin": "Chicago, IL",
  "destination": "Indianapolis, IN",
  "departure": "2026-12-07T15:00:00Z",
  "load_lbs": 24000,
  "interval_miles": 25
}
```

The response includes geocoded endpoints, provider name, up to three route geometries, route distances and durations, checkpoint ETAs and weather, risk miles, average risk, and a `recommended` flag.

### `POST /api/heatmap/`

Returns checkpoint weather for the 0–48 hour forecast shift. The request includes `points` (checkpoint coordinates and optional ETA/route metadata), `departure`, `offset_hours`, and `load_lbs`. At offset zero, each point uses its planned route ETA; later offsets shift each ETA forward.

## Risk classification

The overall checkpoint risk is the highest level produced by wind, rain/showers, or snow. The thresholds below match the current API implementation; boundary values at shared rain/snow cutoffs use the higher risk.

| Condition | Low | Moderate | High | Severe | No Travel |
|---|---:|---:|---:|---:|---:|
| Wind (mph) | `<25` | `25–<35` | `35–<45` | `45–<55` | `≥55` |
| Rain/showers (in/hr) | `<0.10` | `0.10–<0.25` | `0.25–<0.50` | `0.50–1.00` | `>1.00` |
| Snow (in/hr) | `<0.5` | `0.5–<1.0` | `1.0–<2.0` | `2.0–3.0` | `>3.0` |

Wind load overrides only increase risk:

- Wind 45–<55 mph with a load over 30,000 lb becomes **No Travel**.
- Wind 35–<45 mph with a load over 40,000 lb becomes **Severe**.

## Route recommendation

Routes are ordered by:

1. No-travel checkpoints first disqualify a route from beating any route without one.
2. Fewest No Travel miles.
3. Fewest Severe miles.
4. Fewest High miles.
5. Lowest distance-weighted average risk.
6. Shortest travel time.

If every available route has a No Travel checkpoint, the app labels the safest remaining option “Best available” / “No safe route.”

## Testing and checks

There is not a Django `TestCase` suite in this project yet. Run these checks locally:

```powershell
cd backend
python manage.py check
```

```powershell
cd frontend
npm run build
```

## Deployment

The frontend can be built as a static Vite site with `npm run build`; host the `frontend/dist` directory. Its production API URL is configured in `frontend/.env.production` and can be overridden with `VITE_API_URL` at build time. Run the backend with `gunicorn config.wsgi:application --bind 0.0.0.0:$PORT` from `backend/`.

Configure `DJANGO_SECRET_KEY`, `DJANGO_DEBUG=false`, `DJANGO_ALLOWED_HOSTS`, and `CORS_ALLOWED_ORIGINS` on the API host. For this deployment, include `https://spotter-weather-aware-assignment.vercel.app` in `CORS_ALLOWED_ORIGINS`. Add `ORS_API_KEY` if OpenRouteService routing is desired. Do not publish `.env` files or put API keys in frontend variables.

## Assumptions and limitations

- Route providers can return fewer than three distinct routes for some origin/destination pairs. The API tries alternate OSRM paths when available and does not fabricate routes.
- OSRM uses a general driving profile and cannot enforce truck-specific road restrictions. OpenRouteService uses its HGV profile when an API key is configured.
- Checkpoint arrival times are estimated proportionally from the routing provider's total route duration and distance.
- The forecast slider shifts each checkpoint's planned ETA by 0–48 hours; it does not move the truck along the route.
- The API currently converts unavailable hourly weather values to zero. Treat forecasts with missing provider data cautiously.
- Nominatim is a community service; the backend spaces its two geocoding requests by one second.
- The app does not persist trips in a database.

## Project structure

```text
.
├── backend/
│   ├── config/             # Django settings, URL configuration, WSGI
│   ├── routing/            # Routing, weather, risk, and API handlers
│   ├── .env.example        # Safe local environment template
│   ├── manage.py
│   └── requirements.txt
├── frontend/
│   ├── src/
│   │   ├── components/     # MapLibre route map
│   │   ├── App.jsx         # Trip form, presets, route summaries
│   │   ├── main.jsx
│   │   └── styles.css
│   ├── package.json
│   └── vite.config.js
├── .gitignore
└── README.md
```
