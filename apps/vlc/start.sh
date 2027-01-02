#!/bin/sh
# Installed GUI app vlc — standard desktop session (DISPLAY +
# X11 socket from the launcher; D-Bus session bus started here).
if command -v dbus-daemon >/dev/null 2>&1; then
  _addr=$(dbus-daemon --session --fork --print-address 2>/dev/null)
  if [ -n "$_addr" ]; then DBUS_SESSION_BUS_ADDRESS="$_addr"; export DBUS_SESSION_BUS_ADDRESS; fi
  unset _addr
fi
exec /usr/bin/vlc --started-from-file
