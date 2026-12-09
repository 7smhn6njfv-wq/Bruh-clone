#!/bin/sh
# Starts a virtual PulseAudio sink so Chromium has somewhere to play sound; the backend records its monitor.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/run}"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
if command -v pulseaudio >/dev/null 2>&1; then
  pulseaudio -n --daemonize=yes --exit-idle-time=-1 --disable-shm=yes \
    -L "module-native-protocol-unix" \
    -L "module-null-sink sink_name=browser sink_properties=device.description=browser" \
    || echo "PulseAudio did not start; audio will be unavailable."
  pactl set-default-sink browser 2>/dev/null || true
else
  echo "PulseAudio is not installed; audio will be unavailable."
fi
exec node server.js
