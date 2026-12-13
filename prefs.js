// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Daniel Špringl

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function colorButton(settings, key, tooltip) {
    const button = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({with_alpha: true}),
        tooltip_text: tooltip,
        valign: Gtk.Align.CENTER,
    });
    const load = () => {
        const rgba = new Gdk.RGBA();
        if (rgba.parse(settings.get_string(key)))
            button.rgba = rgba;
    };
    load();
    button.connect('notify::rgba', () => {
        // Compare colours, not text: one colour can be written in several ways,
        // and after a reset it would otherwise be stored again right away.
        const stored = new Gdk.RGBA();
        if (!stored.parse(settings.get_string(key)) || !stored.equal(button.rgba))
            settings.set_string(key, button.rgba.to_string());
    });
    const id = settings.connect(`changed::${key}`, load);
    button.connect('destroy', () => settings.disconnect(id));
    return button;
}

function spinRow(settings, key, title, lower, upper, step, digits = 0) {
    const row = new Adw.SpinRow({
        title,
        digits,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export default class TouchDotsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.add(page);

        const colors = new Adw.PreferencesGroup({
            title: _('Colours'),
            description: _('Fill and border, including transparency'),
        });
        page.add(colors);
        const names = [
            ['touch', _('Touch')],
            ['mouse-idle', _('Idle pointer')],
            ['mouse-left', _('Left button')],
            ['mouse-right', _('Right button')],
            ['mouse-middle', _('Middle button')],
        ];
        for (const [name, title] of names) {
            const row = new Adw.ActionRow({title});
            row.add_suffix(colorButton(settings, `${name}-fill`, _('Fill')));
            row.add_suffix(colorButton(settings, `${name}-border`, _('Border')));
            colors.add(row);
        }

        const sizes = new Adw.PreferencesGroup({title: _('Size and behaviour')});
        page.add(sizes);
        sizes.add(spinRow(settings, 'touch-radius', _('Touch radius (px)'), 5, 200, 1));
        sizes.add(spinRow(settings, 'mouse-radius', _('Pointer radius (px)'), 5, 200, 1));
        sizes.add(spinRow(settings, 'border-width', _('Border width (px)'), 0, 20, 1));
        sizes.add(spinRow(settings, 'mouse-hide-seconds',
            _('Hide idle pointer after (s, 0 = never)'), 0, 60, 0.5, 1));

        const reset = new Gtk.Button({label: _('Reset to defaults'), halign: Gtk.Align.CENTER});
        reset.connect('clicked', () => {
            for (const key of settings.settings_schema.list_keys()) {
                if (key !== 'enabled')
                    settings.reset(key);
            }
        });
        const footer = new Adw.PreferencesGroup();
        footer.add(reset);
        page.add(footer);
    }
}
