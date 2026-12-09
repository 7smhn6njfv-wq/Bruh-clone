# BRUH BROWSER

A static GitHub Pages interface paired with an authenticated Docker/Node service that launches Chromium and streams an interactive browser session.

## GitHub Pages UI

`index.html` is static and needs no build step. Publish the repository root using **Settings → Pages**. For this repository, the expected page origin is `https://7smhn6njfv-wq.github.io`.

## Quick start with Docker Compose

This runs the browser backend on your own computer. You will need Docker Desktop (or Docker Engine) with Docker Compose, and Git if you are cloning the repository.

1. Clone the repository and enter its folder:

   ```sh
   git clone https://github.com/7smhn6njfv-wq/Bruh.git
   cd Bruh
   ```

2. Create a private access token in your terminal, then start the container. Keep the token handy; you will enter the same value in the web interface.

   ```sh
   export BROWSER_TOKEN="$(openssl rand -hex 32)"
   docker compose up --build -d
   ```

   On Windows PowerShell, set the variable before starting Compose:

   ```powershell
   $env:BROWSER_TOKEN = (openssl rand -hex 32)
   docker compose up --build -d
   ```

   The first start builds the image and may take a few minutes while Docker downloads Chromium and dependencies. You only need `--build` again if you want to rebuild after changing the project files.

3. Open the GitHub Pages site: `https://7smhn6njfv-wq.github.io`. In its connection fields, enter `http://localhost:3000` as the backend URL and paste the token you created above.

4. Once connected, type a public website address beginning with `https://` or `http://` in the browser toolbar and navigate. Use the page area to interact with the remote browser. Only one browser session can be active at a time.

5. When finished, stop the container from the repository folder:

   ```sh
   docker compose down
   ```

Useful Docker commands:

```sh
docker compose ps                 # Check whether the service is running
docker compose logs -f browser    # Follow backend logs (Ctrl+C exits the log view)
docker compose down               # Stop and remove the container
```

The backend health check is available at `http://localhost:3000/healthz`; it reports service health and does not start a browser session.

## Configuration

- `BROWSER_TOKEN` is required and must be at least 24 characters. The commands above generate a longer random token. Do not commit it or share it in a URL.
- `ALLOWED_ORIGINS` is an optional comma-separated list of exact web page origins. By default, only this repository's GitHub Pages origin is allowed. Set it if you serve the UI from a different origin; origins must match exactly (scheme and host, with port if present).
- The Compose file publishes the backend on port `3000`. If that port is already in use, change the host side of the `ports` entry in `docker-compose.yml` (the number before `:`), then use that port in the web interface.

## Security and deployment

- For remote use, terminate TLS in a trusted reverse proxy. Do not expose an unauthenticated or plain-HTTP public endpoint. The local `http://localhost:3000` example is for use on your own computer.
- Chromium runs inside the container as an unprivileged user. The Docker Compose setup drops Linux capabilities, makes the filesystem read-only, and gives Chromium a temporary filesystem.
- The backend rejects requests to localhost/private/reserved IP addresses, including DNS names resolving to them. This is defense in depth, not a substitute for network egress isolation; DNS can change between validation and connection.
- A session is interactive and can access public websites. Protect the token and backend as you would any remote browsing service.

## Run without Docker

For local development without Docker, install Node.js 20+, run `npm install`, install the matching Playwright Chromium with `npx playwright install chromium`, then launch with `BROWSER_TOKEN=<your-long-random-token> npm start`. Set `ALLOWED_ORIGINS` if the UI is served from an origin other than the default GitHub Pages origin.

## Features

- Live tabs (new, switch, close; popups open as tabs), back, forward and reload.
- Full screen (the remote viewport resizes to your window), keyboard and paste input, a minimizable on-screen keyboard.
- Touch: tap to click, drag to scroll, long-press to right-click, double-tap to double-click.
- Audio: Chromium plays into a virtual PulseAudio sink that ffmpeg streams as 32 kHz mono PCM. The sound button toggles it and stops the stream when muted.
- Low latency: frames come from Chromium's screencast (only when the page changes), are sent as binary JPEG over a WebSocket with a small in-flight window so a slow client skips frames instead of lagging behind. `JPEG_QUALITY` (20-90, default 55) trades sharpness for bandwidth.
