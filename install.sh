#!/bin/bash
set -e
d=~/.local/share/gnome-shell/extensions/touch-dots@local
mkdir -p "$d"

cat > "$d/metadata.json" << 'TOUCHDOTS_EOF'
{
  "uuid": "touch-dots@local",
  "name": "Touch Dots",
  "description": "Shows a circle under every finger on the touchscreen.",
  "shell-version": ["51"]
}
TOUCHDOTS_EOF

cat > "$d/extension.js" << 'TOUCHDOTS_EOF'
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const SIZE = 70;
const style = (fill, edge) => `background-color: rgba(${fill}, 0.45);
    border: 4px solid rgba(${edge}, 0.9); border-radius: ${SIZE}px;`;
const STYLE = style('255, 190, 0', '255, 140, 0');

// Touchpad and mouse clicks. On Wayland mutter reports the right button
// as BUTTON2 and the middle one as BUTTON3.
const BUTTONS = [
    [Clutter.ModifierType.BUTTON1_MASK, STYLE],
    [Clutter.ModifierType.BUTTON2_MASK, style('60, 160, 255', '20, 110, 230')],
    [Clutter.ModifierType.BUTTON3_MASK, style('90, 210, 110', '40, 160, 70')],
];

export default class TouchDots extends Extension {
    enable() {
        this._dots = new Map();
        this._cancel = new Gio.Cancellable();
        this._proc = Gio.Subprocess.new(
            ['/usr/bin/python3', `${this.path}/reader.py`],
            Gio.SubprocessFlags.STDOUT_PIPE);
        this._stream = new Gio.DataInputStream({
            base_stream: this._proc.get_stdout_pipe(),
        });
        this._read(this._stream, this._cancel);

        this._poll = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            this._checkButtons();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _checkButtons() {
        const [x, y, mods] = global.get_pointer();
        for (const [mask, buttonStyle] of BUTTONS) {
            const key = `button${mask}`;
            if (mods & mask)
                this._show(key, x, y, buttonStyle);
            else
                this._hide(key);
        }
    }

    _read(stream, cancel) {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, cancel, (source, result) => {
            let line;
            try {
                [line] = source.read_line_finish_utf8(result);
            } catch (e) {
                if (!cancel.is_cancelled())
                    logError(e, 'Touch Dots');
                return;
            }
            if (line === null || cancel.is_cancelled())
                return;
            this._handle(line);
            this._read(stream, cancel);
        });
    }

    _handle(line) {
        const [slot, x, y] = line.split(' ');
        if (x === 'up') {
            this._hide(slot);
            return;
        }
        const m = Main.layoutManager.primaryMonitor;
        this._show(slot, m.x + Number(x) * m.width, m.y + Number(y) * m.height, STYLE);
    }

    _show(key, x, y, dotStyle) {
        let dot = this._dots.get(key);
        if (!dot) {
            dot = new St.Widget({style: dotStyle, width: SIZE, height: SIZE});
            Main.layoutManager.uiGroup.add_child(dot);
            this._dots.set(key, dot);
        }
        dot.set_position(Math.round(x - SIZE / 2), Math.round(y - SIZE / 2));
        Main.layoutManager.uiGroup.set_child_above_sibling(dot, null);
    }

    _hide(key) {
        const dot = this._dots.get(key);
        if (!dot)
            return;
        this._dots.delete(key);
        dot.ease({
            opacity: 0,
            duration: 350,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => dot.destroy(),
        });
    }

    disable() {
        GLib.source_remove(this._poll);
        this._cancel.cancel();
        this._proc.force_exit();
        this._dots.forEach(dot => dot.destroy());
        this._dots = this._proc = this._stream = this._cancel = null;
    }
}
TOUCHDOTS_EOF

cat > "$d/reader.py" << 'TOUCHDOTS_EOF'
#!/usr/bin/python3
"""Reads the touchscreen and prints 'slot x y' (0..1) or 'slot up'."""
import fcntl, glob, os, struct, subprocess, sys

EV_SYN, EV_ABS = 0, 3
SLOT, POS_X, POS_Y, TRACKING_ID = 0x2f, 0x35, 0x36, 0x39
EVENT = struct.Struct('llHHi')


def find_touchscreen():
    for path in sorted(glob.glob('/dev/input/event*')):
        props = subprocess.run(['udevadm', 'info', '-q', 'property', '-n', path],
                               capture_output=True, text=True).stdout
        if 'ID_INPUT_TOUCHSCREEN=1' in props.splitlines():
            return path
    sys.exit('no touchscreen found')


def axis_range(fd, code):
    data = fcntl.ioctl(fd, 0x80184540 + code, bytes(24))  # EVIOCGABS
    _, low, high = struct.unpack('6i', data)[:3]
    return low, max(high - low, 1)


fd = os.open(find_touchscreen(), os.O_RDONLY)
ranges = {POS_X: axis_range(fd, POS_X), POS_Y: axis_range(fd, POS_Y)}
slot, slots, changed = 0, {}, set()

while True:
    data = os.read(fd, EVENT.size * 64)
    for _, _, kind, code, value in EVENT.iter_unpack(data):
        if kind == EV_ABS:
            if code == SLOT:
                slot = value
                continue
            s = slots.setdefault(slot, {'down': False, POS_X: 0.0, POS_Y: 0.0})
            if code == TRACKING_ID:
                s['down'] = value >= 0
            elif code in ranges:
                low, span = ranges[code]
                s[code] = (value - low) / span
            else:
                continue
            changed.add(slot)
        elif kind == EV_SYN and code == 0:
            for n in changed:
                s = slots[n]
                print(f'{n} {s[POS_X]:.4f} {s[POS_Y]:.4f}' if s['down'] else f'{n} up',
                      flush=True)
            changed.clear()
TOUCHDOTS_EOF

echo 'SUBSYSTEM=="input", KERNEL=="event*", ENV{ID_INPUT_TOUCHSCREEN}=="1", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/70-touch-dots.rules
sudo udevadm control --reload
sudo udevadm trigger --subsystem-match=input
echo "Hotovo. Odhlas se, přihlas a spusť: gnome-extensions enable touch-dots@local"
