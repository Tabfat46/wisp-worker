# Pixel Arcade 50 — Render WebSocket file-transfer edition

This folder adds a standalone, public, read-only arcade file-transfer service to the existing `Tabfat46/wisp-worker` repository. It is isolated from the Cloudflare Worker source and is intended to deploy from the `pixel-arcade-render` branch.

## Files
- `render.yaml` — Render Blueprint; select this custom path when creating the Blueprint.
- `server/server.js` — Node.js HTTP + WebSocket file-transfer server.
- `server/package.json` — server dependency and start script.
- `server/public/arcade-50.html` — 52-game arcade page (50 built-in mini-games plus Drive Mad and Rocketpult).
- `chromebook/arcade-launcher.html` — the one local HTML file to open on the Chromebook.
- `GAME-LIST.txt` — included game names.

## Deploy
The Blueprint creates one Free Node Web Service named `pixel-arcade-wss`, with its root directory set to `render-arcade/server`. Build command: `npm install`. Start command: `npm start`. It needs no access-code environment variable or secret.

Health check: `https://pixel-arcade-wss-o9ou.onrender.com/healthz`  
WebSocket endpoint: `wss://pixel-arcade-wss-o9ou.onrender.com/ws`

## Public endpoint and traffic
The endpoint is intentionally public and read-only. Anyone who knows the URL can download the arcade file. The server limits downloads to three per WebSocket connection and six per client IP per minute. Public use consumes your Render compute and outbound bandwidth.

## Chromebook
1. Copy `chromebook/arcade-launcher.html` to the Chromebook and open it in Chrome.
2. Enter the Render WebSocket URL (`wss://YOUR-SERVICE.onrender.com/ws`).
3. Click **Connect & load 50 games**.

The launcher requests the arcade package over WebSocket. Drive Mad and Rocketpult open in an embedded game frame; their HTML pages and pinned jsDelivr asset requests are served through fixed Render routes (`/games/drive-mad`, `/games/rocketpult`, and `/assets/...`). The server does not proxy arbitrary URLs or arbitrary web pages. The WebSocket connection can close after the arcade file transfers; game assets are fetched from Render as the games run.

## Add more games
For built-in games, update `server/public/arcade-50.html`. For externally hosted full games, add a pinned, allowlisted source to `GAME_SOURCES` in `server/server.js`, store a wrapper under `server/public/games/`, add a catalog entry, and route it through the same fixed proxy pattern. Keep the launcher protocol stable. Push updates to the Render-connected branch; Render redeploys automatically.

## Local test
From `server/`, run `npm install` then `npm start`. Open the launcher and connect to `ws://localhost:10000/ws`.

Use this only where connecting to your own Render service is permitted by the network/device policy.