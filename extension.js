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
// Po puštění prstu se chvíli ignoruje změna polohy kurzoru vyvolaná dotykem.
const TOUCH_GRACE_US = 300000;

// Na Waylandu mutter hlásí pravé tlačítko jako BUTTON2 a prostřední
// jako BUTTON3 (v masce stavu), proto je pořadí takové.
const BUTTONS = [
    [Clutter.ModifierType.BUTTON1_MASK, 'mouse-left'],
    [Clutter.ModifierType.BUTTON2_MASK, 'mouse-right'],
    [Clutter.ModifierType.BUTTON3_MASK, 'mouse-middle'],
];

// Přepočet polohy z dotykové plochy (0..1) na otočený displej.
// Index je transformace monitoru z mutteru: 0, 90, 180, 270 a totéž zrcadlené.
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
        // Malá ikona v horní liště, dokud jsou kroužky zapnuté.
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

        // Poloha a otočení vestavěného displeje, na který patří dotyky.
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
            // Kroužky se s novým vzhledem vytvoří znovu.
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

    // Otočení displeje Shell rozšířením nenabízí, zjišťuje se přes D-Bus mutteru.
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

    // Vzhled a chování podle nastavení (okno předvoleb rozšíření).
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

    // Zapnuto / vypnuto přepínačem: čtečka dotyku a časovač běží jen zapnuté.
    _apply() {
        if (this._settings.get_boolean('enabled'))
            this._start();
        else
            this._stop();
    }

    _start() {
        if (this._poll)
            return;
        // Dotyky chodí z /dev/input (Wayland je klientským oknům nepředává Shellu).
        this._cancel = new Gio.Cancellable();
        this._proc = Gio.Subprocess.new(
            ['/usr/bin/python3', `${this.path}/reader.py`],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        this._stream = new Gio.DataInputStream({
            base_stream: this._proc.get_stdout_pipe(),
        });
        this._read(this._stream, this._cancel);

        // Myš: poloha a tlačítka se zjišťují dotazem, funguje nad všemi okny.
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
        // Nejdřív vyprázdnit, aby onStopped nerušil kroužek podruhé.
        const fading = [...this._fading ?? []];
        this._fading?.clear();
        fading.forEach(dot => dot.destroy());
    }

    _clearTouches() {
        this._touches?.forEach(dot => dot.destroy());
        this._touches?.clear();
    }

    // --- Myš: jeden kroužek, který sleduje kurzor ---

    _tickMouse() {
        const [x, y, mods] = global.get_pointer();
        const moved = x !== this._lastPointer[0] || y !== this._lastPointer[1];
        this._lastPointer = [x, y];
        const pressed = BUTTONS.find(([mask]) => mods & mask);

        // Kroužek je vidět jen chvíli po pohybu nebo stisku myši.
        // Dotyk ho schová; vrátí se, až s myší pohneš.
        const now = GLib.get_monotonic_time();
        const touching = this._touches.size > 0 || now - this._touchAt < TOUCH_GRACE_US;
        if (pressed || (moved && !touching))
            this._mouseActiveAt = now;
        else if (touching)
            this._mouseActiveAt = 0;

        // Doba 0 znamená neschovávat po nečinnosti (po dotyku se schová vždy).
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

    // --- Dotyk: kroužek pod každým prstem ---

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
                    // Jinak by kroužek pod prstem zůstal viset.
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
        // Bez vestavěného displeje se použije primární monitor bez otočení.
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
