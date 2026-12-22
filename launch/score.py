#!/usr/bin/env python3
"""Second Light · an original score for the 60 fps Transit picture lock.
Time coordinates are decoded picture frames. Render with Python, NumPy and FFmpeg.
"""

import re
import subprocess
from pathlib import Path
import numpy as np

RATE, FPS, FRAMES = 48000, 60, 3600
STEP = RATE // FPS
N = FRAMES * STEP
rng = np.random.default_rng(104151)
music, pulse, detail, space = (np.zeros((N, 2), np.float32) for _ in range(4))
duck = np.zeros(N, np.float32)


def time(frames):
    return np.arange(round(frames * STEP)) / RATE


def hz(note):
    return 440 * 2 ** ((note - 69) / 12)


def sine(cycles):
    return np.sin(2 * np.pi * cycles)


def ramp(q):
    return np.sin(np.clip(q, 0, 1) * np.pi / 2) ** 2


def shape(t, attack, release):
    return ramp(t / attack) * ramp((t[-1] - t) / release)


def air(t, lo, hi):
    size = 1 << (len(t) - 1).bit_length()
    f = np.fft.rfftfreq(size, 1 / RATE)
    spectrum = np.fft.rfft(rng.standard_normal(size))
    y = np.fft.irfft(spectrum * (1 - np.exp(-((f / lo) ** 2))) * np.exp(-((f / hi) ** 2)))[: len(t)]
    return y / np.std(y)


def send(bus, frame, v, gain, pan=0, wet=0.26):
    start = round(frame * STEP)
    a, b = max(0, start), min(N, start + len(v))
    if b <= a:
        return
    seg = slice(a - start, b - start)
    pos = np.asarray(pan)
    phi = (1 + (pos[seg] if pos.ndim else pos)) * (np.pi / 4)
    for i, weight in enumerate((np.cos(phi), np.sin(phi))):
        samples = v[seg] * gain * weight
        bus[a:b, i] += samples
        if wet:
            space[a:b, i] += samples * wet


def velvet(f, k, g, n=116, pan=0, bright=0.65, bus=music):
    """Unison felt strings. Upper partials die away first; the hammer is very short."""
    t = time(n)
    x = hz(k) * t
    y = np.zeros_like(t)
    for h, weight in enumerate(
        (1, 0.54, 0.36, 0.29, 0.14, 0.12, 0.065, 0.061, 0.036, 0.025, 0.018, 0.015), 1
    ):
        phase = h * x * np.sqrt(1 + 0.00011 * h * h) + rng.uniform(-0.085, 0.085)
        phase += 0.007 * h * (1 - np.exp(-18 * t))
        tone = 0.64 * sine(phase) + 0.36 * sine(phase * 1.0014 + 0.037)
        decay = 0.72 + h * (0.29 + 0.018 * max(0, k - 61)) + 0.03 * h * h
        y += weight * bright ** min(3, h - 1) * tone * np.exp(-t * decay)
    y *= shape(t, 0.0028, min(t[-1] * 0.46, 0.32))
    a = t[:4800]
    y[: len(a)] += 0.117 * bright * air(a, 450, 3900) * np.exp(-55 * a) * shape(a, 0.001, 0.021)
    send(bus, f, np.tanh(0.98 * y), g, pan, 0.59)


def light(f, k, g, pan=0, n=32, glass=0.6, move=False):
    """A pitched wooden attack with a rounded bell tail, optionally following a packet."""
    t = time(n)
    x = hz(k) * t + 0.036 * (1 - np.exp(-63 * t))
    mod = (0.035 + 0.14 * glass * np.exp(-20 * t)) * sine(2.001 * x)
    y = 0.86 * sine(x + mod) * np.exp(-5.8 * t) + 0.42 * sine(2.003 * x + 0.04) * np.exp(-13 * t)
    y += glass * (0.19 * sine(3.985 * x) + 0.16 * sine(5.11 * x + 0.03)) * np.exp(-29 * t)
    y += 0.113 * air(t, 930, 5150) * np.exp(-109 * t)
    y *= shape(t, 0.0016, min(0.125, t[-1] * 0.38))
    if move:
        pan = pan * (0.15 + 0.85 * ramp(t / 0.25))
    send(detail, f, y, g, pan, 0.49)


def soft(f, end, keys, g, attack=0.64, release=0.61, shine=0.7):
    """Open-voiced bowed ensemble with independent drift, bow speeds and swell."""
    t = time(end - f)
    env = shape(t, attack, release)
    for side in (-1, 1):
        breath = air(t, 1460, 6130) * (0.6 + 0.4 * sine(2.7 * t + side * 0.18))
        send(music, f, breath * env**2, g * shine * 0.065, 0.76 * side, 0.44)
    for j, k in enumerate(keys):
        pan = (-0.21, 0.36, -0.52, 0.54, -0.13)[j]
        for side in (-1, 1):
            drift = 0.116 * sine(rng.uniform(0.21, 0.38) * t + rng.random()) + 0.027 * sine(
                4.62 * t + rng.random()
            )
            x = hz(k) * (1 + side * rng.uniform(0.0016, 0.0043)) * t + drift + rng.random()
            # Rounded saw and triangular waves, with a brighter attack near the crest.
            y = sine(x) + 0.37 * sine(2 * x + 0.04) + 0.186 * sine(3 * x + 0.1)
            y += (
                shine
                * (0.2 + 0.8 * env)
                * (0.19 * sine(4 * x) + 0.125 * sine(5 * x) + 0.097 * sine(6 * x) + 0.06 * sine(8 * x))
            )
            v = y * env * (0.86 + 0.14 * sine(rng.uniform(0.37, 0.6) * t + rng.random()))
            send(music, f, v, g * 0.56, pan + 0.32 * side, 0.6)


def arc(f, end, keys, g):
    # Reverse the chord, not the film: the swell stops on the downbeat.
    t = time(end - f)
    a = t / t[-1]
    for i, k in enumerate(keys):
        x = hz(k) * (t - 0.0009 * t * t / t[-1])
        v = sine(x) + 0.54 * sine(x * 2 + 0.12) + 0.29 * sine(3 * x + 0.04) + 0.18 * sine(4 * x + 0.19)
        v += air(t, 440, 2300) * 0.17
        send(music, f, v * a**2.7 * shape(t, 0.04, 0.041), g, (-1) ** i * 0.56, 0.41)


def sing(f, k, n, g, pan=0):
    t = time(n)
    ph = hz(k) * t - 0.17 * (1 - np.exp(-28 * t)) + 0.047 * sine(4.9 * t + 0.15) * ramp(t / 0.45)
    env = shape(t, 0.069, min(0.29, 0.5 * t[-1]))
    for i, d in enumerate((-0.0029, 0, 0.003)):
        p = ph * (1 + d)
        reed = sine(p) + 0.36 * sine(p * 2 + 0.11) + 0.19 * sine(p * 3 + 0.17) + 0.07 * sine(p * 4)
        send(music, f, reed * env, g * (0.57 if i == 1 else 0.24), pan + (i - 1) * 0.49, 0.56)


def engine(f, k, n, g, edge=0.6):
    t = time(n)
    x = hz(k) * t + 0.042 * (1 - np.exp(-25 * t))
    v = (
        sine(x)
        + 0.37 * sine(2 * x + 0.14)
        + edge * np.exp(-4.8 * t) * (0.31 * sine(3 * x) + 0.23 * sine(4 * x + 0.05) + 0.11 * sine(6 * x))
    )
    env = (0.65 + 0.35 * np.exp(-2.4 * t)) * shape(t, 0.011, min(0.19, 0.46 * t[-1]))
    send(music, f, np.tanh(1.09 * v) * env, g, 0, 0.023)


def drum(f, g=0.45, root=46, tail=1):
    t = time(31 * tail)
    p = root * t + 2.25 * (1 - np.exp(-40 * t)) + 0.17 * (1 - np.exp(-142 * t))
    v = np.tanh(1.29 * sine(p) + 0.23 * sine(2 * p)) * np.exp(-7.6 * t / tail)
    v += (0.115 * air(t, 800, 3300) + 0.17 * sine(151 * t)) * np.exp(-74 * t)
    send(pulse, f, v * shape(t, 0.0015, 0.067), g, 0, 0.018)
    a = round(f * STEP)
    section = duck[a : a + len(t)]
    np.maximum(section, ramp(t / 0.002) * np.exp(-11 * t) * min(1, g / 0.4), out=section)


def rim(f, g, pan=-0.12):
    t = time(17)
    hit = (0.66 * sine(204 * t + 0.43 * (1 - np.exp(-64 * t))) + 0.32 * sine(373 * t)) * np.exp(-28 * t)
    tail = air(t, 880, 5600) * (0.43 * np.exp(-20 * t) + 0.19 * np.exp(-46 * t))
    send(pulse, f, (hit + tail) * shape(t, 0.0017, 0.071), g, pan, 0.36)
    send(pulse, f + 0.86, tail * shape(t, 0.002, 0.053), g * 0.72, -pan * 2, 0.17)


def grain(f, g, pan, n=7):
    t = time(n)
    v = air(t, 4940, 9490) * shape(t, 0.004, 0.55 * t[-1]) * np.exp(-18 * t)
    send(pulse, f, v, g, pan, 0.12)


def cut(f, k, g):
    t = time(64)
    x = hz(k) * t + 1.51 * (1 - np.exp(-21 * t))
    y = (sine(x) + 0.5 * sine(x * 2) + 0.23 * sine(x * 3.01)) * np.exp(-4.7 * t)
    y += 0.29 * air(t, 103, 1050) * np.exp(-13 * t)
    send(pulse, f, shape(t, 0.003, 0.22) * y, g, 0, 0.18)


def swoop(a, b, x, y, level=0.056):
    # The three big camera moves have continuous, directional sound, not extra drum fills.
    t = time(b - a)
    u = t / t[-1]
    v = air(t, 175, 1370) + 0.36 * air(t, 1820, 5350)
    send(detail, a, v * np.sin(np.pi * u) ** 2, level, x + (y - x) * ramp(u), 0.32)


def transit(f, notes, offsets, level, wide=False):
    for j, (k, delta) in enumerate(zip(notes, offsets)):
        at = f + delta
        velvet(at, k, level * (1, 0.84, 0.83, 0.98)[j], 115, (-0.2, 0.21, -0.1, 0.14)[j], 0.83)
        if wide:
            sing(at - 2, k - 12, (59, 42, 49, 89)[j], level * 0.61)


def intro():
    # C# E B A. This phrase returns, in the same register, when the planet reappears.
    soft(-33, 269, (49, 57, 64, 68), 0.058, 1.84, 0.89, 0.34)
    engine(5, 30, 207, 0.14, 0.28)
    transit(9, (73, 76, 71, 69), (0, 22, 52, 105), 0.224)
    for f, k in ((9, 49), (31, 52), (61, 54)):
        light(f, k, 0.103, -0.22, 8, 0.28)
    sing(104, 57, 118, 0.074, -0.09)
    arc(162, 239, (52, 57, 61), 0.074)
    # Research cards: one continuous broken chord in a dotted pulse, then a pickup.
    soft(221, 427, (45, 54, 61, 64), 0.074, 0.54, 0.87, 0.48)
    soft(383, 547, (47, 54, 59, 64), 0.073, 0.65, 0.62, 0.51)
    engine(239, 38, 164, 0.218)
    engine(410, 40, 107, 0.202)
    for j, (f, k) in enumerate(((252, 66), (331, 69), (410, 71))):
        velvet(f, k, 0.235, 103, (j - 1) * 0.21, 0.94)
        light(f, k - 12, 0.091, (j - 1) * 0.32, 32, 0.41)
        for offset, note in [(26.4, k - 12), (52.8, (61, 64, 68)[j])]:
            velvet(f + offset, note, 0.077, 47, -0.27 if offset < 30 else 0.28, 0.64)
    for f, k in [(476, 66), (489, 68), (502, 71)]:
        velvet(f, k, 0.092, 32, 0.34, 0.72)
    for f, g in [(410, 0.098), (463, 0.155), (489, 0.195)]:
        drum(f, g, 41, 0.75)
    arc(432, 520, (47, 59, 64), 0.085)


def swarm():
    # Each group launches every 14.1 frames, not every 15. Drums and bass share that clock.
    soft(502, 687, (49, 57, 64, 68), 0.083, 0.45, 0.52)
    soft(628, 816, (45, 54, 61, 64), 0.09, 0.64, 0.72)
    cut(520, 30, 0.32)
    engine(530, 30, 106, 0.255)
    for j, k in enumerate((54, 61, 64, 66, 69, 68, 71, 73, 76, 78)):
        f = 530.5 + 14.1 * j
        p = (-0.71, 0.37, -0.5, 0.75, -0.28, 0.45, -0.56, 0.31, -0.31, 0.58)[j]
        light(
            f, k, (0.148, 0.121, 0.157, 0.135, 0.189, 0.154, 0.171, 0.14, 0.179, 0.16)[j], p, 23, 0.49, True
        )
        if j in (0, 4, 7):
            drum(f, 0.35)
        if j in (2, 6):
            rim(f, 0.145)
    drum(656, 0.51, 49)
    velvet(656, 66, 0.243, 104, -0.22, 0.86)
    engine(658, 38, 113, 0.272)
    sing(654, 69, 83, 0.084, 0.13)
    for i in range(6):
        light(683 + 3.3 * i, (73, 71, 69, 66, 64, 61)[i], 0.099, -0.57 + i * 0.23, 21, 0.46)
    for f, k in ((712, 57), (740, 61), (754, 64)):
        velvet(f, k, 0.112, 43, 0.28, 0.79)
    rim(712, 0.149)
    drum(740, 0.257)
    arc(724, 780, (45, 52, 61), 0.058)
    # A six-beat answer follows the dip; the groove recedes on the question.
    soft(758, 992, (45, 52, 59, 61), 0.083, 0.57, 0.78)
    for f, k, n in ((780, 69, 48), (825, 66, 46), (869, 64, 46), (915, 68, 53)):
        sing(f - 3, k - 12, n + 12, 0.093)
        velvet(f, k, 0.157, n + 14, -0.12, 0.67)
    for i, k in enumerate((33, 33, 40)):
        f = 780 + 60 * i
        drum(f, (0.442, 0.395, 0.298)[i])
        engine(f + 2, k, 56, 0.244)
        if i < 2:
            rim(f + 30, 0.158)
        grain(f + 15, 0.048, 0.39, 10)
        grain(f + 45, 0.038, -0.45)
    soft(927, 1185, (44, 52, 56, 59, 64), 0.068, 0.85, 0.83, 0.44)
    velvet(964, 71, 0.246, 144, 0.13, 0.72)
    engine(964, 37, 154, 0.21, 0.23)
    for i in range(1, 4):
        velvet(964 + 22.5 * i, 71, 0.092 * 0.62 ** (i - 1), 52, (-1) ** i * 0.58, 0.43)
    for f, k in ((1025, 64), (1090, 68), (1121, 71)):
        velvet(f, k, 0.128, 73, -0.28, 0.54)
    arc(1092, 1175, (47, 52, 56), 0.058)


def route():
    # A flurry of very small pulses narrows to precisely two voices.
    engine(1176, 35, 74, 0.201)
    velvet(1176, 59, 0.179, 65, -0.35)
    for i, k in enumerate((59, 66, 71, 73, 78, 71, 76, 78, 83, 78, 83, 85)):
        light(1193 + 5.69 * i, k, 0.055 + 0.0009 * i, -0.62 + i * 0.081, 13, 0.14)
    swoop(1193, 1241, -0.69, 0.16, 0.025)
    cut(1261, 35, 0.19)
    light(1283, 73, 0.256, 0.23, 41, 0.72)
    light(1301, 78, 0.231, 0.62, 53, 0.38)
    soft(1295, 1444, (42, 49, 57, 64), 0.072, 0.54, 0.7, 0.45)
    engine(1302, 30, 99, 0.175)
    velvet(1302, 57, 0.172, 97, -0.23)
    # The zoom is audible during travel; the pluck is on readable focus, not on lens start.
    arc(1384, 1436, (49, 57, 61), 0.069)
    soft(1421, 1610, (45, 54, 57, 64), 0.085, 0.56, 0.65)
    soft(1546, 1692, (47, 54, 59, 64), 0.084, 0.54, 0.56)
    drum(1436, 0.37)
    engine(1437, 38, 127, 0.229)
    for a, b, k, p in ((1467, 1488, 69, -0.37), (1558, 1584, 73, 0.47)):
        swoop(a, b, -p, p, 0.034 if p < 0 else 0.023)
        light(b, k, 0.158, p, 28, 0.38)
        velvet(b, k - 12, 0.204, 78, p, 0.78)
    arc(1544, 1584, (52, 59), 0.057)
    for f, k in ((1512, 61), (1536, 66), (1608, 64), (1632, 59)):
        velvet(f, k, 0.108, 41, -0.22, 0.68)
    engine(1584, 40, 79, 0.209)
    drum(1584, 0.335, 41)
    rim(1632, 0.102)
    swoop(1663, 1686, 0.59, -0.49, 0.026)


def question():
    # A quiet unresolved interval is held through the flat trace; don't mute the room tone.
    soft(1666, 1944, (49, 56, 59, 64), 0.063, 0.58, 0.79, 0.38)
    light(1688, 73, 0.179, -0.38, 33, 0.62)
    velvet(1688, 61, 0.192, 95, -0.19, 0.61)
    engine(1689, 37, 88, 0.155)
    sing(1721, 59, 76, 0.061, -0.2)
    swoop(1739, 1788, -0.67, -0.33, 0.023)
    velvet(1790, 66, 0.215, 89, -0.37, 0.73)
    light(1790, 54, 0.175, -0.53, 37, 0.24)
    engine(1790, 30, 61, 0.214)
    # The dry rim of a missing note. The bass only returns on alternating beats.
    grain(1867, 0.043, 0.48, 6)
    # The D natural against C# is the wrong prediction. Resolve down a semitone.
    soft(1922, 2117, (44, 52, 59, 62), 0.073, 0.47, 0.85, 0.54)
    velvet(1928, 62, 0.22, 121, 0.22, 0.64)
    velvet(1929, 56, 0.156, 108, -0.27, 0.55)
    sing(1997, 61, 92, 0.094, -0.16)
    for f, k in ((1928, 37), (2000, 37), (2072, 37)):
        engine(f, k, 35, 0.204, 0.22)
        light(f, 49, 0.108, -0.18, 26, 0.26)
    arc(2023, 2108, (49, 56, 61), 0.067)


def relay():
    # Three six-beat phrases. Each handoff adds one layer; the bass never resets to bar one.
    rows = [
        (2108, 2292, 38, (45, 54, 57, 61), (54, 61, 64, 69, 66, 61)),
        (2292, 2465, 40, (47, 56, 59, 64), (56, 64, 66, 71, 68, 64)),
        (2465, 2642, 30, (49, 57, 61, 64), (57, 64, 68, 73, 69, 64)),
    ]
    for j, (start, end, root, chord, line) in enumerate(rows):
        beat = (end - start) / 6
        soft(start - 16, end + 27, chord, 0.075 + 0.01 * j, 0.51, 0.63, 0.6 + j * 0.3)
        light(start, (78, 76, 73)[j], 0.179, (0.32, -0.38, 0.36)[j], 41, 0.54)
        for i, k in enumerate(line):
            f = start + beat * i
            velvet(
                f + (0, 0.32, -0.45, 0.08, 0.56, -0.26)[i],
                k,
                (0.149, 0.091, 0.124, 0.143, 0.118, 0.087)[i],
                34,
                (-1) ** i * (0.21 + 0.12 * j),
                0.63 + 0.08 * j,
            )
            if i in (0, 3):
                engine(f + 1, root, beat * (2.91 if j < 2 else 2.3), 0.215 + 0.018 * j)
            if (j == 0 and i == 4) or (j == 1 and i in (0, 2, 3, 5)) or j == 2:
                light(
                    f + 0.51 * beat,
                    k + 7 if i in (0, 3) else chord[2] + 12,
                    0.072 + 0.016 * (i % 3),
                    (-1) ** i * (0.31 + 0.17 * j),
                    22,
                    0.19,
                )
            if j == 2:
                grain(f + 0.75 * beat, 0.019, 0.4 if i % 2 else -0.4, 6)
        for step in ((0, 3), (0, 2.5, 4), (0, 1.5, 3, 4.5))[j]:
            drum(start + step * beat, 0.31 + 0.048 * j, 46)
        for step in ((2,), (1, 4.5), (1, 4))[j]:
            rim(start + step * beat, 0.105 + 0.022 * j)
        sing(start + beat * 1.42, (57, 59, 61)[j], beat * 3.6, 0.069 + 0.014 * j)
    swoop(2239, 2291, 0.33, -0.52, 0.025)
    swoop(2410, 2464, -0.47, 0.32, 0.027)
    arc(2549, 2642, (49, 61, 64), 0.086)
    # The two specialists receive the same motif in contrary stereo positions.
    soft(2621, 2760, (45, 54, 61, 64), 0.105, 0.53, 0.5, 1)
    soft(2716, 2892, (47, 54, 59, 64), 0.114, 0.58, 0.58, 1.14)
    cut(2642, 38, 0.36)
    engine(2643, 38, 90, 0.251)
    light(2675, 69, 0.221, -0.55, 45, 0.58)
    light(2685, 73, 0.213, 0.55, 49, 0.58)
    for f, k, n in ((2642, 66, 51), (2685, 69, 51), (2738, 71, 79), (2801, 68, 59)):
        sing(f - 3, k - 12, n + 10, 0.113)
        velvet(f, k, 0.188, n, -0.18, 0.76)
    # Accelerando from the chat tempo to the measured bar spacing (11.88 frames).
    beats = 2738 + np.cumsum(np.linspace(14.62, 11.88, 12))
    for f in (2707, 2738, beats[3], beats[7]):
        drum(f, 0.39 if f == 2738 else 0.3)
    engine(2739, 40, 133, 0.241)
    rim(beats[1], 0.129)
    rim(beats[5], 0.148)
    for i, k in enumerate((59, 64, 68, 71, 76, 71, 68, 64, 59, 56, 52)):
        light(beats[i], k, 0.092 + 0.026 * (i % 3), (-1) ** i * 0.45, 24, 0.36)
    arc(2801, 2876, (47, 56, 59), 0.078)


def resolve():
    # The leading green edge, measured on the encoded picture, precedes the completed rise.
    soft(2864, 2968, (45, 52, 59, 61), 0.065, 0.57, 0.45, 0.47)
    for slot, (f, k) in enumerate(
        ((2897, 52), (2909, 57), (2921, 61), (2933, 64), (2944, 69), (2956, 73), (2992, 76))
    ):
        pan = (-0.64, -0.48, -0.32, -0.16, 0, 0.16, 0.64)[slot]
        light(
            f, k, (0.194, 0.146, 0.159, 0.174, 0.156, 0.196, 0.222)[slot], pan, 18 if slot < 6 else 52, 0.47
        )
        velvet(f, k - 12, 0.141 if slot % 2 == 0 else 0.097, 29 if slot < 6 else 63, pan * 0.73, 0.73)
        if slot in (0, 3, 6):
            drum(f, 0.223 if slot < 6 else 0.294, 55, 0.59)
    # Let the seventh hit ring. One continuous pickup, no second tap on the caption.
    soft(2992, 3136, (40, 47, 57, 59, 64), 0.096, 0.54, 0.69, 0.89)
    engine(2992, 40, 98, 0.217)
    sing(2993, 64, 99, 0.103)
    arc(2993, 3119, (47, 56, 59, 64), 0.117)
    # Return of the opening melody in A major, at twice the scale. No new drum loop.
    soft(3100, 3262, (45, 52, 56, 61, 64), 0.135, 0.49, 0.65, 1.48)
    soft(3220, 3364, (42, 49, 54, 57, 61), 0.13, 0.67, 0.79, 1.32)
    cut(3119, 33, 0.475)
    drum(3119, 0.373, 55, 1.3)
    engine(3121, 33, 117, 0.331)
    transit(3119, (73, 76, 71, 69), (0, 44, 104, 176), 0.269, True)
    sing(3117, 52, 124, 0.135, -0.31)
    sing(3158, 57, 164, 0.099, 0.32)
    velvet(3119, 81, 0.11, 159, -0.55, 0.66)
    velvet(3163, 85, 0.091, 137, 0.54, 0.61)
    velvet(3120, 52, 0.152, 147, -0.37, 0.79)
    velvet(3121, 57, 0.154, 131, 0.41, 0.79)
    engine(3236, 38, 94, 0.272)
    sing(3230, 54, 90, 0.093, 0.25)
    for i, k in enumerate((57, 61, 64, 69)):
        velvet(3180 + 30 * i, k, 0.086, 48, (-1) ** i * 0.42)
    # Dots travel right to left. The mark is fully assembled on 3375, not on the dissolve at 3362.
    swoop(3338, 3376, 0.71, -0.64, 0.019)
    arc(3303, 3375, (52, 59, 64), 0.077)
    soft(3359, 3593, (45, 52, 59, 64), 0.082, 0.49, 1.73, 0.51)
    engine(3375, 33, 167, 0.211, 0.35)
    cut(3375, 33, 0.199)
    for i, k in enumerate((52, 57, 62, 71, 76)):
        velvet(3375 + 0.57 * i, k, 0.154 - i * 0.014, 133, -0.43 + 0.22 * i, 0.69)
    light(3375, 69, 0.168, -0.36, 78, 0.39)
    sing(3375, 62, 62, 0.076, 0.23)
    sing(3430, 61, 109, 0.071, -0.15)
    velvet(3434, 73, 0.131, 159, 0.11, 0.46)


def render():
    dry = music * (1 - 0.44 * duck[:, None]) + pulse + detail
    t = time(182)
    fft_size = 1 << (N + len(t) - 2).bit_length()
    for side in (0, 1):
        ir = (air(t, 215, 4250) * np.exp(-3.71 * t) + air(t, 290, 1560) * np.exp(-2.47 * t)) * shape(
            t, 0.087, 0.6
        )
        ir *= 0.53 / np.sqrt(ir @ ir)
        for ms, gain in [(24, 0.12), (48, 0.096), (71, -0.104), (113, 0.084), (179, 0.061)]:
            ir[round((ms + side * 11) * RATE / 1000)] += gain
        feed = 0.7 * space[:, side] + 0.3 * space[:, 1 - side]
        dry[:, side] += np.fft.irfft(np.fft.rfft(feed, fft_size) * np.fft.rfft(ir, fft_size), fft_size)[:N]
    # Make the two missing verification beats audible without cutting the seventh attack.
    for a, b, c, d, depth in [
        (1248, 1262, 1281, 1284, 0.77),
        (2851, 2889, 2896, 2897, 0.78),
        (2962, 2972, 2990, 2992, 0.95),
        (3090, 3111, 3116, 3119, 0.65),
    ]:
        x = np.arange((d - a) * STEP) / STEP + a
        dry[a * STEP : d * STEP] *= (1 - depth * ramp((x - a) / (b - a)) * ramp((d - x) / (d - c)))[:, None]
    dry[:STEP] *= ramp(np.arange(STEP) / STEP)[:, None]
    dry[-RATE:] *= ramp(np.arange(RATE)[::-1] / RATE)[:, None]
    return dry


def process(v, *opts):
    return subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-nostdin",
            "-f",
            "f32le",
            "-ar",
            str(RATE),
            "-ac",
            "2",
            "-i",
            "pipe:0",
            *opts,
        ],
        input=np.asarray(v, dtype="<f4").tobytes(),
        capture_output=True,
        check=True,
    )


def level(v):
    report = (
        process(v, "-af", "ebur128=framelog=verbose:peak=true", "-f", "null", "-")
        .stderr.decode()
        .split("Summary:")[-1]
    )
    return [float(re.search(x, report)[1]) for x in (r"I:\s+([-\d.]+)", r"Peak:\s+([-\d.]+)")]


def master(v):
    eq = (
        "highpass=f=27:p=2,equalizer=f=320:t=q:w=0.9:g=-1.6,"
        "highshelf=f=1260:g=3.2:t=q:w=0.68,highshelf=f=4300:g=1.8:t=q:w=0.65"
    )
    v = np.frombuffer(process(v, "-af", eq, "-f", "f32le", "-").stdout, "<f4").reshape(-1, 2)
    target = -14
    gain = target - level(v)[0]
    for _ in range(4):
        filters = f"volume={gain:.4f}dB,aresample=192000,alimiter=limit=0.79:attack=4:release=77:level=0:latency=1,aresample=48000"
        result = process(v, "-af", filters, "-f", "f32le", "-")
        samples = np.frombuffer(result.stdout, "<f4").reshape(-1, 2)
        assert samples.shape == v.shape
        loud, peak = level(samples)
        if abs(loud - target) < 0.15 and peak <= -1.5:
            break
        gain += target - loud
    assert abs(loud - target) < 0.15 and peak <= -1.5, (loud, peak)
    print(f"Second Light · {loud} LUFS / {peak} dBTP · {len(samples) / RATE}s")
    process(
        samples,
        "-loglevel",
        "error",
        "-map_metadata",
        "-1",
        "-c:a",
        "pcm_s24le",
        "-y",
        str(Path.cwd() / "score.wav"),
    )


if __name__ == "__main__":
    intro()
    swarm()
    route()
    question()
    relay()
    resolve()
    master(render())
