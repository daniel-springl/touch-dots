import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {QuickToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

// Průměr kroužku v pixelech: prst je větší, myš menší.
const TOUCH_SIZE = 70;
const MOUSE_SIZE = 36;
const POLL_MS = 16;
// Kroužek myši zmizí po této době bez pohybu (mikrosekundy).
const MOUSE_HIDE_US = 2 * GLib.USEC_PER_SEC;
// Po puštění prstu se chvíli ignoruje změna polohy kurzoru vyvolaná dotykem.
const TOUCH_GRACE_US = 300000;

const style = (size, fill, fillAlpha, edge, edgeAlpha = 0.9, border = 4) =>
    `background-color: rgba(${fill}, ${fillAlpha});
     border: ${border}px solid rgba(${edge}, ${edgeAlpha}); border-radius: ${size}px;`;

const TOUCH_STYLE = style(TOUCH_SIZE, '255, 190, 0', 0.45, '255, 140, 0');

// Myš v klidu: jen jemný bílý kroužek kolem kurzoru.
const MOUSE_IDLE = style(MOUSE_SIZE, '255, 255, 255', 0.10, '255, 255, 255', 0.55, 3);
// Myš při stisku. Na Waylandu mutter hlásí pravé tlačítko jako BUTTON2
// a prostřední jako BUTTON3 (v masce stavu), proto je pořadí takové.
const MOUSE_PRESSED = [
    [Clutter.ModifierType.BUTTON1_MASK, style(MOUSE_SIZE, '255, 190, 0', 0.55, '255, 140, 0')],
    [Clutter.ModifierType.BUTTON2_MASK, style(MOUSE_SIZE, '60, 160, 255', 0.55, '20, 110, 230')],
    [Clutter.ModifierType.BUTTON3_MASK, style(MOUSE_SIZE, '90, 210, 110', 0.55, '40, 160, 70')],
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

        this._indicator = new DotsIndicator(this._settings);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);

        this._settingsId = this._settings.connect('changed::enabled', () => this._apply());
        this._apply();
    }

    disable() {
        this._settings.disconnect(this._settingsId);
        this._stop();
        this._indicator.quickSettingsItems.forEach(item => item.destroy());
        this._indicator.destroy();
        this._indicator = this._settings = this._touches = this._fading = null;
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
        this._touches?.forEach(dot => dot.destroy());
        this._touches?.clear();
        this._fading?.forEach(dot => dot.destroy());
        this._fading?.clear();
    }

    // --- Myš: jeden kroužek, který sleduje kurzor ---

    _tickMouse() {
        const [x, y, mods] = global.get_pointer();
        const moved = x !== this._lastPointer[0] || y !== this._lastPointer[1];
        this._lastPointer = [x, y];
        const pressed = MOUSE_PRESSED.find(([mask]) => mods & mask);

        // Kroužek je vidět jen chvíli po pohybu nebo stisku myši.
        // Dotyk ho schová; vrátí se, až s myší pohneš.
        const now = GLib.get_monotonic_time();
        const touching = this._touches.size > 0 || now - this._touchAt < TOUCH_GRACE_US;
        if (pressed || (moved && !touching))
            this._mouseActiveAt = now;
        else if (touching)
            this._mouseActiveAt = 0;

        if (!pressed && (!this._mouseActiveAt || now - this._mouseActiveAt > MOUSE_HIDE_US)) {
            this._mouse?.hide();
            return;
        }
        if (!this._mouse) {
            this._mouse = new St.Widget({width: MOUSE_SIZE, height: MOUSE_SIZE});
            Main.layoutManager.uiGroup.add_child(this._mouse);
        }
        this._mouse.show();
        this._mouse.set_style(pressed ? pressed[1] : MOUSE_IDLE);
        this._place(this._mouse, MOUSE_SIZE, x, y);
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
                if (!cancel.is_cancelled())
                    console.warn('Touch Dots: čtečka dotyku skončila (chybí udev pravidlo?)');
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
        const m = Main.layoutManager.primaryMonitor;
        this._showTouch(slot, m.x + Number(x) * m.width, m.y + Number(y) * m.height);
    }

    _place(dot, size, x, y) {
        dot.set_position(Math.round(x - size / 2), Math.round(y - size / 2));
        Main.layoutManager.uiGroup.set_child_above_sibling(dot, null);
    }

    _showTouch(slot, x, y) {
        let dot = this._touches.get(slot);
        if (!dot) {
            dot = new St.Widget({style: TOUCH_STYLE, width: TOUCH_SIZE, height: TOUCH_SIZE});
            Main.layoutManager.uiGroup.add_child(dot);
            this._touches.set(slot, dot);
        }
        this._place(dot, TOUCH_SIZE, x, y);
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
                this._fading?.delete(dot);
                dot.destroy();
            },
        });
    }
}
