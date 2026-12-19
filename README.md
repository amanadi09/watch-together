# Watch Together

A minimal two-person room for local movie playback and a low-bandwidth WebRTC call. The browser opens the selected movie with an object URL; the server has no upload route, and movie bytes are never sent through Socket.IO or WebRTC. Only playback timestamps/events, chat, WebRTC signalling, and the camera/microphone call use the network.

## Requirements

- Node.js 20+ and npm (or Docker)
- Camera/microphone and local-file access are available only in a secure context: HTTPS in production, or localhost for development.
- Each person must independently select a copy of the same movie.

## Run locally

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

Open `http://localhost:5173` in two browser profiles. Create a room in one and open its invite link in the other. The browser prompts for camera/microphone access when **Enable camera & mic** is pressed.

## Environment

Copy `.env.example` to `.env` for local server configuration. The server loads this file automatically.

| Variable | Purpose |
| --- | --- |
| `PORT` | Express and Socket.IO port (default `3001`) |
| `NODE_ENV` | Set to `production` to serve the Vite build |
| `TURN_URLS` | Optional comma-separated TURN URLs, e.g. `turn:turn.example.net:3478,turns:turn.example.net:5349` |
| `TURN_USERNAME` | TURN username from your provider |
| `TURN_PASSWORD` | TURN credential from your provider |
| `CLIENT_ORIGIN` | Optional exact browser origin for Socket.IO CORS, e.g. `https://watch.example.net` |
| `VITE_SERVER_URL` | Frontend build-time URL of a separately hosted backend, e.g. `https://watch-api.onrender.com`; leave blank for same-origin deployment |

The public Google STUN server is used by default. TURN is required for some restrictive carrier, corporate, and symmetric-NAT networks. Obtain a TURN service (or run coturn), configure UDP/TCP and preferably TLS TURN reachability, then set the three `TURN_*` variables. A production TURN service should provide short-lived credentials or enforce bandwidth/usage limits; credentials sent to a browser are not secret from that browser's user.

## Deploy with HTTPS

The included Dockerfile builds the Vite frontend and runs it with Express and Socket.IO on port `3001`. One service/host serves both the app and signalling, so Socket.IO automatically uses the same origin.

1. Push this project to a Git provider and create a Docker web service (for example, on Render) from the repository. Set the health check path to `/health` and the exposed port to `3001`.
2. Set `NODE_ENV=production` and `TURN_URLS`, `TURN_USERNAME`, and `TURN_PASSWORD` in the host's environment settings. Set `CLIENT_ORIGIN` to the final HTTPS origin if you want to restrict signalling origins.
3. Use the host-provided HTTPS URL or attach a domain and enable its managed TLS certificate. Do not serve camera/microphone access over plain HTTP.
4. Open that public HTTPS URL on both devices, create/join a room, allow camera/microphone permissions, and select each local movie.

For self-hosting, run the container behind a TLS-terminating reverse proxy that supports WebSocket upgrades and forwards `/socket.io/` as well as normal HTTP requests. The app itself listens on `0.0.0.0:$PORT`.

Example:

```sh
docker build -t watch-together .
docker run --rm -p 3001:3001 \
  -e NODE_ENV=production \
  -e TURN_URLS='turn:turn.example.net:3478,turns:turn.example.net:5349' \
  -e TURN_USERNAME='your-turn-user' \
  -e TURN_PASSWORD='your-turn-credential' \
  watch-together
```

The project does not create hosting accounts or provision a public hostname; the HTTPS URL is assigned by the selected deployment provider.

### Use Vercel for the frontend

Vercel can host the Vite frontend, but this app also needs a persistent Node.js + Socket.IO server. Vercel's static frontend deployment does not run this Express/WebSocket server. Deploy the backend separately (for example, as the Docker web service above on Render), then configure:

1. On the backend host, set `NODE_ENV=production` and `CLIENT_ORIGIN=https://<your-vercel-domain>` (no trailing slash). Add TURN variables there if you use TURN.
2. In Vercel project settings, add `VITE_SERVER_URL=https://<your-backend-host>` (no trailing slash) as a build environment variable, then redeploy the frontend.
3. Use the Vercel HTTPS URL to create and share rooms. Check that the backend's `/health` endpoint responds with `{"ok":true}` and that its `/api/config` endpoint is reachable from the browser.

The backend URL must be publicly reachable over HTTPS and support WebSocket upgrades for Socket.IO. Keep `CLIENT_ORIGIN` equal to the exact production Vercel origin; Vercel preview URLs have different origins.

### Quick public test with a temporary HTTPS tunnel

This is the fastest way to test from a second network without deploying. Install Cloudflare Tunnel (`winget install --id Cloudflare.cloudflared`), then:

1. In the project folder, run `npm install` once and start the app with `npm run dev`. Keep this terminal open.
2. In a second terminal, run `cloudflared tunnel --url http://localhost:5173`. Wait for the `https://….trycloudflare.com` address.
3. Open that HTTPS address on your device, create a room there, and share its invite link with your partner. Both people must use the tunnel address; a `localhost` link always points back to the recipient's own device.
4. Keep both the app and tunnel terminals running during the test. The temporary URL changes when the tunnel restarts.

The tunnel is suitable for a temporary test, not a permanent deployment. The Vite dev server proxies API and Socket.IO/WebSocket traffic to the local Node server. For a stable link, use the Docker deployment above.

## Use

- **Room:** Create a private room and send the generated URL/ID. A room reserves two participant identities, allows reconnection for 60 seconds, and rejects a third participant.
- **Call:** Each person presses **Enable camera & mic** and grants browser permissions. If camera access is unavailable but microphone access works, audio-only calling is attempted. Use the mic/camera buttons to mute or disable outgoing video.
- **Low bandwidth:** Auto mode starts at 180p/8 FPS, monitors WebRTC RTT, packet loss, and available bitrate, and drops to 96p or audio-only on a weak link. After recovery it raises quality gradually. 240p, 180p, 96p, and audio-only can also be selected manually. Audio is capped near 24 Kbps; video is capped at up to 120 Kbps.
- **Movie:** Choose an MP4/WebM or another browser-supported local video. Play, pause, and seek are relayed as small events; the app also sends a timestamp every three seconds. Small drift is corrected by temporary playback-rate adjustment and large drift by seeking. Select **Compare SHA-256** on both devices to compare their files; hashing is chunked locally and only the digest, filename, and size are shared.
- **Chat:** Room text messages are relayed to the other connected participant.

Movie playback is local and continues if the network disconnects. Playback synchronisation resumes when a participant reconnects.

## Test on two networks

1. Deploy to a publicly reachable HTTPS URL (or use the temporary tunnel above) and configure TURN if available.
2. Open the URL on an Android Chrome device using mobile data (not the same Wi-Fi) and on a second device at a different location.
3. Create and join a room. Verify the third-device attempt is rejected.
4. Grant camera/microphone permissions on both devices; verify live video and two-way audio. Test mute, camera off, and each manual quality.
5. Select the same local video on both devices. Compare hashes, then test play, pause, seek, and reconnect one browser.
6. To confirm media routing, inspect `chrome://webrtc-internals` on desktop Chrome. Check candidate-pair `localCandidateType`/`remoteCandidateType` for `relay` when TURN is used; confirm no movie file request/upload in the browser Network panel. This application does not send movie bytes.

## Limitations

WebRTC direct reachability depends on both networks and browser/device permissions. STUN alone cannot traverse every NAT/firewall; a reachable TURN service is necessary when direct ICE candidates fail. The project includes configuration for TURN but does not bundle or host a TURN server. A deployment URL and real different-network camera test require the operator's hosting/TURN accounts and devices; they cannot be truthfully claimed from a local build.
