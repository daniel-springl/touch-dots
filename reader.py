#!/usr/bin/python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Daniel Špringl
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
