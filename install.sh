#!/bin/bash
# Nainstaluje Touch Dots z tohoto repozitáře.
set -e
cd "$(dirname "$(readlink -f "$0")")"
d=~/.local/share/gnome-shell/extensions/touch-dots@local

mkdir -p "$d/schemas"
cp metadata.json extension.js prefs.js reader.py "$d/"
cp schemas/*.gschema.xml "$d/schemas/"
glib-compile-schemas "$d/schemas"

rule=/etc/udev/rules.d/70-touch-dots.rules
if ! cmp -s 70-touch-dots.rules "$rule"; then
    sudo install -m 644 70-touch-dots.rules "$rule"
    sudo udevadm control --reload
    sudo udevadm trigger --subsystem-match=input
fi

echo "Hotovo. Odhlas se, přihlas a spusť: gnome-extensions enable touch-dots@local"
