# Pixel Arcade 50 — Render WebSocket file-transfer edition

This folder adds a standalone, public, read-only arcade file-transfer service to the existing `Tabfat46/wisp-worker` repository. It is isolated from the Cloudflare Worker source and is intended to deploy from the `pixel-arcade-render` branch.

## Files
- `render.yaml` — Render Blueprint; select this custom path when creating the Blueprint.
- `server/server.js` — Node.js HTTP + WebSocket file-transfer server.
- `server/package.json` — server dependency and start script.
- `server/public/arcade-50.html` — self-contained 50-game arcade page.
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

The launcher requests only the bundled arcade file. It does not proxy arbitrary web pages. The transferred page runs in a sandboxed iframe and continues working after the transfer connection closes.

## Add more games
Keep the Chromebook launcher unchanged. Update `server/public/arcade-50.html`, keeping all assets and code inline so it remains a single transferable file. Add the game's metadata to the `games` array and its implementation in the relevant game functions. Push the update to the Render-connected branch; Render can redeploy the changed arcade file automatically.

## Local test
From `server/`, run `npm install` then `npm start`. Open the launcher and connect to `ws://localhost:10000/ws`.

Use this only where connecting to your own Render service is permitted by the network/device policy.