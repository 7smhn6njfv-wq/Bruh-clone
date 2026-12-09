FROM mcr.microsoft.com/playwright:v1.55.0-noble

# PulseAudio gives Chromium a virtual sound card; ffmpeg captures it for streaming.
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends pulseaudio pulseaudio-utils ffmpeg \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 XDG_RUNTIME_DIR=/tmp/run
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY --chown=pwuser:pwuser server.js index.html start.sh ./
RUN chmod +x start.sh
USER pwuser
EXPOSE 3000
CMD ["./start.sh"]
