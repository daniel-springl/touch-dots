# Touch Dots

A GNOME Shell extension that shows where you touch and click. Handy for screen recordings, tutorials and presentations on touchscreen devices.

## Features

- A dot under every finger on the touchscreen
- A subtle ring around the mouse pointer, hidden after a while without movement or when you touch the screen
- A different colour for left, right and middle mouse button
- Configurable fill and border colours (with transparency), radius, border width and hide delay
- On/off toggle in the system menu
- English and Czech

## Requirements

- GNOME Shell 51 on Wayland
- A touchscreen
- `python3`, `glib-compile-schemas` and `msgfmt` (on Fedora: `sudo dnf install python3 glib2 gettext`)

Tested on a Dell Latitude 7320 Detachable with Fedora.

## Installation

```bash
git clone https://github.com/daniel-springl/touch-dots.git
cd touch-dots
./install.sh
```

Log out and back in, then enable the extension:

```bash
gnome-extensions enable touch-dots@danielspringl.cz
```

## Settings

```bash
gnome-extensions prefs touch-dots@danielspringl.cz
```

## Permissions and privacy

GNOME Shell on Wayland does not give the extension the position of each finger, so a small helper (`reader.py`) reads the touchscreen from `/dev/input`.

To allow this, `install.sh` asks for `sudo` and installs a udev rule (`/etc/udev/rules.d/70-touch-dots.rules`). **The rule lets every program run by the logged-in user read the touchscreen**, not only this extension. Install it only if you are fine with that.

The extension does not store or send any data.

## Known limitations

- Screen rotation is not handled; coordinates assume the default orientation.
- Touches are mapped to the primary monitor.
- If the touchscreen is disconnected, turn Touch Dots off and on again in the system menu.

## Troubleshooting

```bash
gnome-extensions info touch-dots@danielspringl.cz   # should be ACTIVE
pgrep -af reader.py                                 # the helper should be running
journalctl --user -b | grep -i "touch dots"         # errors
```

## Uninstall

```bash
gnome-extensions disable touch-dots@danielspringl.cz
rm -r ~/.local/share/gnome-shell/extensions/touch-dots@danielspringl.cz
sudo rm /etc/udev/rules.d/70-touch-dots.rules
```

## License

[GPL-2.0-or-later](LICENSE) © 2026 Daniel Špringl
