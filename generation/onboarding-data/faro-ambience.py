"""Rebuild the original sound assets for Faro’s Spanish preview."""
import argparse
import json
from pathlib import Path

import numpy as np
from scipy.io import wavfile
from scipy.signal import butter, sosfilt

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('output', type=Path)
ROOT = parser.parse_args().output
(ROOT / 'assets').mkdir(parents=True, exist_ok=True)
RATE = 48_000
RNG = np.random.default_rng(4012)
TAU = 2 * np.pi

def time(seconds):
    return np.arange(round(seconds * RATE)) / RATE

def filter_noise(t, low, high):
    cutoff = high if low == 0 else [low, high]
    kind = 'lowpass' if low == 0 else 'bandpass'
    section = butter(2, cutoff, fs=RATE, btype=kind, output='sos')
    warmup = RATE // 8
    samples = sosfilt(section, RNG.normal(size=len(t) + warmup))[warmup:]
    return samples / np.sqrt(np.mean(samples ** 2))

def fade(y, samples):
    samples = min(samples, len(y) // 2)
    if samples:
        ramp = np.sin(np.linspace(0, np.pi / 2, samples)) ** 2
        y[:samples] *= ramp
        y[-samples:] *= ramp[::-1]
    return y

def hum(t, low, high, rate, depth=.3):
    envelope = (1 - depth) + depth * np.sin(TAU * rate * t + .8) ** 2
    return filter_noise(t, low, high) * envelope

def write(name, samples, rms_db):
    samples = fade(samples, 120 if len(samples) < RATE * 2 else RATE // 12)
    target = 10 ** (rms_db / 20)
    gain = min(target / np.sqrt(np.mean(samples ** 2)), .85 / np.max(np.abs(samples)))
    wavfile.write(ROOT / 'assets' / (name + '.wav'), RATE, np.int16(samples * gain * 32767))

def add_at(base, item, at):
    start = round(at * RATE)
    used = min(len(item), len(base) - start)
    if used > 0:
        base[start:start + used] += item[:used]

def tone(t, hz, decay):
    return np.sin(TAU * hz * t) * np.exp(-decay * t)

def granular(t, low, high, strokes, decay):
    result = np.zeros_like(t)
    grains = time(.15)
    for at, strength in strokes:
        burst = filter_noise(grains, low, high) * np.exp(-decay * grains)
        add_at(result, fade(burst, 200) * strength, at)
    return result

def footstep(stone):
    t = time(.36 if stone else .46)
    body = .68 * tone(t, 113 if stone else 74, 33) + .23 * tone(t, 205, 39)
    sole = .35 * filter_noise(t, 120, 900 if stone else 1600) * np.exp(-25 * t)
    toe = float(RNG.uniform(.06, .095))
    if stone:
        heel_and_toe = body + sole + granular(t, 400, 1350, [(toe, .22)], 43)
        dry = heel_and_toe.copy()
        add_at(heel_and_toe, dry * .15, .057)
        add_at(heel_and_toe, dry * .07, .111)
        return fade(heel_and_toe, 140)
    grains = [(toe + float(RNG.uniform(0, .14)), float(RNG.uniform(.08, .28))) for _ in range(14)]
    return fade(body + sole + granular(t, 650, 4600, grains, 52), 160)

def footsteps(duration, stone):
    t = time(duration)
    steps = np.zeros_like(t)
    at = float(RNG.uniform(.13, .34))
    while at < duration - .4:
        add_at(steps, footstep(stone) * float(RNG.uniform(.72, 1.25)), at)
        at += float(RNG.uniform(.66, .98) if stone else RNG.uniform(.51, .75))
    return steps

t = time(25)
room = .9 * hum(t, 36, 145, .13, .45) + .24 * hum(t, 120, 370, .11, .45) + .06 * hum(t, 320, 840, .07)
write('cottage-room', room, -29)

t = time(25)
harbor = .52 * hum(t, 38, 200, .14, .6) + .23 * hum(t, 200, 650, .11, .4)
for i, at in enumerate([.7, 2.3, 4.5, 6.8, 8.2, 10.2, 12.4, 13.6, 15.7, 18.5, 20.0, 22.2, 24.0]):
    lap_t = time(float(RNG.uniform(.67, 1.16)))
    phase = lap_t / lap_t[-1]
    swell = np.sin(np.pi * phase) ** 2 * np.exp(-1.5 * phase)
    lap = swell * (.64 * filter_noise(lap_t, 110, 690) + .14 * filter_noise(lap_t, 680, 1600))
    add_at(harbor, lap * (.85 + .2 * np.sin(i * 2.1)), at)
write('night-harbor', harbor, -25)

t = time(1.25)
fundamental = 88.5
phase = TAU * (fundamental * t + 2.4 * (1 - np.exp(-24 * t)) / 24 - .16 * t ** 2)
horn = sum(weight * np.sin(harmonic * phase + shift) for harmonic, weight, shift in (
    (1, .76, .3), (2, .29, 1.5), (3, .2, 2.2), (4, .095, 1.1), (5, .045, .9), (6, .023, 0)))
horn *= (1 - np.exp(-52 * t)) * (1 + .035 * np.sin(TAU * 5.2 * t))
horn *= np.exp(-np.maximum(t - .71, 0) * 9.5)
horn += .025 * filter_noise(t, 110, 430) * (1 - np.exp(-30 * t)) * np.exp(-np.maximum(t - .65, 0) * 11)
write('ship-horn', horn, -11)

write('path-steps', footsteps(11, False), -23)

t = time(16)
swells = 0.30 + .33 * (1 + np.sin(TAU * .18 * t + .2)) / 2 + .5 * (1 + np.sin(TAU * .31 * t + 1.7)) ** 2 / 4
wind = swells * (1.1 * filter_noise(t, 42, 225) + .33 * filter_noise(t, 188, 680) + .14 * filter_noise(t, 620, 1780))
write('tower-wind', wind, -22)

t = time(1.9)
door = np.zeros_like(t)
t_wood = time(1.41)
creak_phase = TAU * (138 * t_wood + 55 * t_wood ** 2 - 11 * t_wood ** 3 + 3.3 * np.sin(TAU * 1.1 * t_wood))
shudder = np.sin(np.pi * t_wood / t_wood[-1]) ** .75 * (.45 + .55 * np.sin(TAU * 3.3 * t_wood + .7) ** 2)
creak = shudder * (.4 * np.sin(creak_phase) + .13 * np.sin(creak_phase * 2.06) + .15 * filter_noise(t_wood, 165, 1030))
add_at(door, creak, .10)
add_at(door, granular(t, 90, 580, [(0, .82), (.16, .3), (.51, .21), (1.11, .19)], 43), .02)
write('stuck-wooden-door', door, -20)

write('stair-steps', footsteps(7, True), -23)

for surface, low, decay in [('stone', 210, 42), ('wood', 112, 53)]:
    t = time(.47)
    material = .69 * tone(t, low, decay) + .24 * tone(t, low * 1.67, decay * 1.22)
    ring = .23 * tone(t, 1363, 30) + .118 * tone(t, 2087, 31) + .049 * tone(t, 3251, 32)
    handle = .18 * (tone(t, 1171, 43) + .52 * tone(t, 2447, 48))
    contact = material + ring + .14 * filter_noise(t, 170, 2750) * np.exp(-71 * t)
    add_at(contact, handle, .059 if surface == 'stone' else .072)
    write('lantern-on-' + surface, contact, -18)

t = time(.85)
rope = .51 * filter_noise(t, 135, 780) + .31 * filter_noise(t, 760, 2600) + .065 * filter_noise(t, 2400, 5800)
rope *= np.sin(np.pi * t / t[-1]) ** 1.1 * (.51 + .45 * np.sin(TAU * 5 * t + .2) ** 2)
rope += granular(t, 420, 4300, [(.12, .18), (.20, .27), (.34, .22), (.42, .21), (.53, .38), (.61, .27), (.68, .17)], 48)
write('rope-from-gear', rope, -21)

t = time(1.86)
crank = np.zeros_like(t)
tick_t = time(.12)
for i, at in enumerate([.09, .23, .38, .50, .59, .69, .77, .88, .98, 1.08, 1.21, 1.36, 1.52]):
    tick = (.72 * tone(tick_t, 355 + 11 * (i % 4), 66) + .39 * tone(tick_t, 906, 91) + .26 * tone(tick_t, 1680, 79) + .3 * filter_noise(tick_t, 400, 2400) * np.exp(-92 * tick_t))
    add_at(crank, fade(tick, 52) * float(RNG.uniform(.52, .93)), at)
crank += .15 * filter_noise(t, 95, 435) * np.sin(np.pi * t / t[-1]) ** 2
write('hand-crank', crank, -20)

annotations = json.loads(Path('books/la-luz-del-faro/ambience/es.json').read_text())
for name, sound in annotations['sounds'].items():
    sound['asset'] = {
        'path': f'assets/{name}.wav',
        'source': f'Original local Codex procedural synthesis in faro-ambience.py, sound {name}, fixed seed 4012.',
        'license': 'Project-original generated preview asset.',
    }
# The indoors scene has faint filtered air, never an outdoor fog or harbor cue.
# Give the distant first call enough presence in narration without boosting the bed.
for cue in annotations['cues']:
    if cue['id'] == 'first-ship-call':
        cue['gainDb'] = -10
    if cue['id'].startswith('reply-'):
        cue['gainDb'] = -11
(ROOT / 'es.json').write_text(json.dumps(annotations, ensure_ascii=False, indent=2) + '\n')
