# FitPulse

[![CI](https://github.com/RMXofficial/fitpulse/actions/workflows/ci.yml/badge.svg)](https://github.com/RMXofficial/fitpulse/actions/workflows/ci.yml)

> **Note:** a personal portfolio project, not a commercial product or a medical tool. The demo mode uses made-up data.

A self-hosted fitness dashboard, installable as a PWA, that syncs wearable data through the **Google Health API (v4)**, stores it in SQLite and derives its own recovery, training-load, stress and sleep estimates.

Built around a Fitbit band. Node.js with no web framework and no front-end build step; the only direct runtime dependency is `web-push`.

> The computed scores are estimates for personal use. They are **not medical measurements or medical advice**.

| Today | Plan | Live | Sleep | Trends |
|---|---|---|---|---|
| ![Today](docs/screenshots/today.png) | ![Plan](docs/screenshots/plan.png) | ![Live](docs/screenshots/live.png) | ![Sleep](docs/screenshots/sleep.png) | ![Trends](docs/screenshots/trends.png) |

*Screenshots show demo mode with synthetic data.*

## Features

- **Sync:** OAuth 2.0 with offline access, periodic polling, an optional webhook, and per-data-type error isolation with a diagnostics view.
- **Estimates:** heart-rate zones (Karvonen), strain (Banister TRIMP), sleep score, recovery against a personal baseline, training load, stress ([method and sources](docs/STRESS.md)) and a fitness-based "body age".
- **Daily plan:** a rule-based coach that schedules training intensity, caffeine cut-off, wind-down and bedtime, and shows why.
- **Live workouts:** heart rate over Web Bluetooth, RR-interval HRV (RMSSD, DFA-α1), GPS and motion from the phone, zone cues.
- **Strength:** estimated one-rep max, progression suggestions and weekly sets per muscle.
- **Extras:** web push reminders, early-illness warning, pulse-oximeter input and a last-seen map for the band.

## Demo mode

Demo mode fills a local database with 60 days of generated data. It needs no Google account and no wearable.

```bash
npm ci
npm run demo      # http://localhost:3500, password: demo
```

Keep demo mode on your own machine: its password and signing secret are public.

## Stack

| Layer | Technology |
|---|---|
| Server | Node.js ≥ 22.13: `node:http`, `node:sqlite`, `fetch`, `node:crypto` |
| Front end | Vanilla JavaScript ES modules, hand-written SVG charts, service worker |
| Device APIs | Web Bluetooth, Web Push, Geolocation, DeviceMotion |
| Tests | `node:test` |
| Deployment | systemd and nginx templates in [`deploy/`](deploy) |

## Architecture

```mermaid
flowchart LR
  band[Wearable] -->|phone app| health[Google Health API]
  health -->|OAuth 2.0, polling / webhook| sync[Sync workers]
  subgraph server[Node.js server]
    sync --> db[(SQLite)]
    db --> calc[Metrics, stress, coach]
    calc --> api[HTTP API]
    calc --> push[Reminder scheduler]
  end
  api <--> pwa[PWA in the browser]
  band -.->|Bluetooth heart rate| pwa
  push -->|Web Push| pwa
```

## Quick start with your own data

1. In Google Cloud, create a project, enable the **Google Health API** and create an OAuth client of type *Web application*.
2. Add the redirect URI `<PUBLIC_URL>/auth/google/callback`.
3. Add the read-only scopes listed in [`src/google.js`](src/google.js) and add yourself as a test user. Apps left in *Testing* status get refresh tokens that expire after 7 days.
4. Configure and start:

```bash
cp .env.example .env    # fill in the Google client, APP_PASSWORD and APP_SECRET
npm ci
npm start
```

5. Open the app, log in and choose **Settings → Connect**.

For a server install, adapt [`deploy/fitpulse.service`](deploy/fitpulse.service) and [`deploy/nginx-fitpulse.conf`](deploy/nginx-fitpulse.conf) and terminate TLS at nginx.

## Tests

```bash
npm test
```

38 tests cover the calculations, the coach scenarios, Bluetooth packet parsing, token encryption and a full sync against a mocked Google Health API. They do not call Google or real hardware. GitHub Actions runs them on Node.js 22 and 26 for pushes to `main` and for pull requests.

## Design decisions

- **Few dependencies.** Node's built-ins cover HTTP, storage and cryptography, which keeps the install small and easy to audit.
- **SQLite.** One user and one server; no separate database process to run.
- **Personal baselines.** Recovery and stress compare you with your own recent history rather than a population average.
- **Explainable rules instead of a model.** The coach is deterministic, so every suggestion can be traced to its inputs and tested.
- **Security basics.** Google tokens are encrypted at rest (AES-256-GCM), sessions are signed HttpOnly cookies, login attempts are rate-limited and the server binds to `127.0.0.1` by default.

## Limitations

- Single user; there are no accounts or roles.
- Estimates have not been clinically validated. The reference values behind "body age" are approximate (see `src/bodyage.js`).
- Data is only as fresh as the wearable's sync to Google, and available data types depend on device and region.
- Web Bluetooth is not available in iOS Safari; hardware support varies.
- Login rate limiting is in memory and trusts the `X-Real-IP` header, so expose the app only behind a reverse proxy that sets it.
- The service is not containerised.
- The UI loads fonts from Google Fonts, and the band map embeds OpenStreetMap, so those requests leave your server.

## License

[MIT](LICENSE) © 2026 Boris Goshevski
