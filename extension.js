// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Daniel Špringl

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {QuickToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

const POLL_MS = 16;
// Pointer moves caused by a touch are ignored for a moment after lifting the finger.
const TOUCH_GRACE_US = 300000;

// On Wayland mutter reports the right button as BUTTON2 and the middle one
// as BUTTON3 (in the state mask), hence this order.
const BUTTONS = [
    [Clutter.ModifierType.BUTTON1_MASK, 'mouse-left'],
    [Clutter.ModifierType.BUTTON2_MASK, 'mouse-right'],
    [Clutter.ModifierType.BUTTON3_MASK, 'mouse-middle'],
];

// Maps a position on the touch panel (0..1) to the rotated display.
// The index is the mutter monitor transform: 0, 90, 180, 270 and the flipped ones.
const TRANSFORMS = [
    (u, v) => [u, v],
    (u, v) => [1 - v, u],
    (u, v) => [1 - u, 1 - v],
    (u, v) => [v, 1 - u],
    (u, v) => [1 - u, v],
    (u, v) => [v, u],
    (u, v) => [u, 1 - v],
    (u, v) => [1 - v, 1 - u],
];

const DotsToggle = GObject.registerClass(
class DotsToggle extends QuickToggle {
    constructor(settings) {
        super({
            title: _('Touch Dots'),
            iconName: 'input-touchpad-symbolic',
            toggleMode: true,
        });
        settings.bind('enabled', this, 'checked', Gio.SettingsBindFlags.DEFAULT);
    }
});

const DotsIndicator = GObject.registerClass(
class DotsIndicator extends SystemIndicator {
    constructor(settings) {
        super();
        // Small icon in the top bar while the dots are on.
        this._indicator = this._addIndicator();
        this._indicator.iconName = 'input-touchpad-symbolic';

        const toggle = new DotsToggle(settings);
        toggle.bind_property('checked', this._indicator, 'visible',
            GObject.BindingFlags.SYNC_CREATE);
        this.quickSettingsItems.push(toggle);
    }
});

export default class TouchDots extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._touches = new Map();
        this._fading = new Set();
        this._mouse = null;
        this._lastPointer = [-1, -1];
        this._mouseActiveAt = 0;
        this._touchAt = 0;

        // Position and rotation of the built-in display, which receives the touches.
        this._builtin = null;
        this._displayCancel = new Gio.Cancellable();
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => {
            this._clearTouches();
            this._readDisplay();
        });
        this._readDisplay();

        this._indicator = new DotsIndicator(this._settings);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);

        this._loadConfig();
        this._settingsId = this._settings.connect('changed', (_settings, key) => {
            if (key === 'enabled') {
                this._apply();
                return;
            }
            this._loadConfig();
            // Dots are recreated with the new look.
            this._mouse?.destroy();
            this._mouse = null;
            this._clearTouches();
        });
        this._apply();
    }

    disable() {
        this._settings.disconnect(this._settingsId);
        Main.layoutManager.disconnect(this._monitorsId);
        this._displayCancel.cancel();
        this._displayCancel = this._builtin = null;
        this._stop();
        this._indicator.quickSettingsItems.forEach(item => item.destroy());
        this._indicator.destroy();
        this._indicator = this._settings = this._touches = this._fading = null;
    }

    // The Shell does not expose display rotation to extensions; ask mutter over D-Bus.
    _readDisplay() {
        const name = 'org.gnome.Mutter.DisplayConfig';
        const cancel = this._displayCancel;
        Gio.DBus.session.call(name, '/org/gnome/Mutter/DisplayConfig', name,
            'GetCurrentState', null, null, Gio.DBusCallFlags.NONE, -1, cancel,
            (bus, result) => {
                try {
                    const [, monitors, logical] = bus.call_finish(result).recursiveUnpack();
                    if (cancel.is_cancelled())
                        return;
                    const connector = monitors.find(([, , props]) => props['is-builtin'])?.[0][0];
                    const found = logical.find(l => l[5].some(([c]) => c === connector));
                    this._builtin = found
                        ? {x: found[0], y: found[1], transform: found[3]}
                        : null;
                } catch (e) {
                    if (!cancel.is_cancelled())
                        logError(e, 'Touch Dots');
                }
            });
    }

    // Look and behaviour from the settings (extension preferences window).
    _loadConfig() {
        const s = this._settings;
        const border = s.get_int('border-width');
        const make = (name, size, width) => ({
            size,
            style: `background-color: ${s.get_string(`${name}-fill`)};
                border: ${width}px solid ${s.get_string(`${name}-border`)};
                border-radius: ${size}px;`,
        });
        const touchSize = 2 * s.get_int('touch-radius');
        const mouseSize = 2 * s.get_int('mouse-radius');
        this._looks = {
            'touch': make('touch', touchSize, border),
            'mouse-idle': make('mouse-idle', mouseSize, Math.max(border - 1, 0)),
        };
        BUTTONS.forEach(([, name]) => (this._looks[name] = make(name, mouseSize, border)));
        this._mouseHideUs = s.get_double('mouse-hide-seconds') * GLib.USEC_PER_SEC;
    }

    // On / off toggle: the touch reader and the timer run only when on.
    _apply() {
        if (this._settings.get_boolean('enabled'))
            this._start();
        else
            this._stop();
    }

    _start() {
        if (this._poll)
            return;
        // Touches come from /dev/input (on Wayland the Shell does not see those sent to client windows).
        this._cancel = new Gio.Cancellable();
        this._proc = Gio.Subprocess.new(
            ['/usr/bin/python3', `${this.path}/reader.py`],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        this._stream = new Gio.DataInputStream({
            base_stream: this._proc.get_stdout_pipe(),
        });
        this._read(this._stream, this._cancel);

        // Mouse: position and buttons are polled, which works over all windows.
        this._poll = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._tickMouse();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stop() {
        if (this._poll) {
            GLib.source_remove(this._poll);
            this._poll = null;
        }
        this._cancel?.cancel();
        this._proc?.force_exit();
        this._cancel = this._proc = this._stream = null;

        this._mouse?.destroy();
        this._mouse = null;
        this._clearTouches();
        // Clear first so that onStopped does not destroy a dot twice.
        const fading = [...this._fading ?? []];
        this._fading?.clear();
        fading.forEach(dot => dot.destroy());
    }

    _clearTouches() {
        this._touches?.forEach(dot => dot.destroy());
        this._touches?.clear();
    }

    // --- Mouse: a single dot following the pointer ---

    _tickMouse() {
        const [x, y, mods] = global.get_pointer();
        const moved = x !== this._lastPointer[0] || y !== this._lastPointer[1];
        this._lastPointer = [x, y];
        const pressed = BUTTONS.find(([mask]) => mods & mask);

        // The dot is visible only for a while after the mouse moves or is pressed.
        // A touch hides it until the mouse moves again.
        const now = GLib.get_monotonic_time();
        const touching = this._touches.size > 0 || now - this._touchAt < TOUCH_GRACE_US;
        if (pressed || (moved && !touching))
            this._mouseActiveAt = now;
        else if (touching)
            this._mouseActiveAt = 0;

        // 0 means never hide when idle (a touch still hides it).
        const idle = this._mouseHideUs > 0 && now - this._mouseActiveAt > this._mouseHideUs;
        if (!pressed && (!this._mouseActiveAt || idle)) {
            this._mouse?.hide();
            return;
        }
        const look = this._looks[pressed ? pressed[1] : 'mouse-idle'];
        if (!this._mouse) {
            this._mouse = new St.Widget();
            Main.layoutManager.uiGroup.add_child(this._mouse);
        }
        this._mouse.show();
        this._mouse.set_style(look.style);
        this._mouse.set_size(look.size, look.size);
        this._place(this._mouse, look.size, x, y);
    }

    // --- Touch: a dot under every finger ---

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
            if (line === null) {
                if (!cancel.is_cancelled()) {
                    console.warn('Touch Dots: touch reader exited (missing udev rule?)');
                    // Otherwise the dot under a finger would stay on screen.
                    this._clearTouches();
                }
                return;
            }
            if (cancel.is_cancelled())
                return;
            this._handle(line);
            this._read(stream, cancel);
        });
    }

    _handle(line) {
        const [slot, x, y] = line.split(' ');
        this._touchAt = GLib.get_monotonic_time();
        if (x === 'up') {
            this._hideTouch(slot);
            return;
        }
        // Without a built-in display use the primary monitor, unrotated.
        const builtin = this._builtin;
        const m = Main.layoutManager.monitors.find(
            monitor => monitor.x === builtin?.x && monitor.y === builtin?.y) ??
            Main.layoutManager.primaryMonitor;
        const [u, v] = TRANSFORMS[builtin?.transform ?? 0](Number(x), Number(y));
        this._showTouch(slot, m.x + u * m.width, m.y + v * m.height);
    }

    _place(dot, size, x, y) {
        dot.set_position(Math.round(x - size / 2), Math.round(y - size / 2));
        Main.layoutManager.uiGroup.set_child_above_sibling(dot, null);
    }

    _showTouch(slot, x, y) {
        let dot = this._touches.get(slot);
        if (!dot) {
            const {style, size} = this._looks.touch;
            dot = new St.Widget({style, width: size, height: size});
            Main.layoutManager.uiGroup.add_child(dot);
            this._touches.set(slot, dot);
        }
        this._place(dot, this._looks.touch.size, x, y);
    }

    _hideTouch(slot) {
        const dot = this._touches.get(slot);
        if (!dot)
            return;
        this._touches.delete(slot);
        this._fading.add(dot);
        dot.ease({
            opacity: 0,
            duration: 350,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => {
                if (this._fading?.delete(dot))
                    dot.destroy();
            },
        });
    }
}
