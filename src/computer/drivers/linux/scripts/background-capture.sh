if ! read_geometry; then
  echo 'could not determine the capture geometry on the current X11 screen' >&2
  exit 3
fi
before_geometry=$geometry_json
if command -v import >/dev/null 2>&1; then
  import -window "$rolebox_capture_window_id" "$rolebox_capture_path" >/dev/null
else
  echo "ROLEBOX_BACKGROUND_UNSUPPORTED: Linux background window capture requires ImageMagick import (-window <id>); $rolebox_capture_install_hint" >&2
  exit 127
fi
if ! read_geometry || [ "$before_geometry" != "$geometry_json" ]; then
  echo 'screenshot geometry changed; take a fresh screenshot' >&2
  exit 3
fi
printf '%s\n' "$geometry_json"
