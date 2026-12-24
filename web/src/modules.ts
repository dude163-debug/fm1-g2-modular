// SPDX-License-Identifier: GPL-3.0-only
// The module library: definitions (shared with the editor) and DSP implementations.

import type { ModuleDef, ParamDef, PortDef } from './patch';

export interface Voice {
  /** octaves relative to middle C (MIDI 60) */
  pitch: number;
  gate: number;
  velocity: number;
  /** a clock tick (24 per quarter note) falls in this block */
  clock: boolean;
  /** the root note of the scale (the arpeggiator's ROOT setting on the FM-1), octaves relative to middle C */
  root: number;
}

export interface Ctx {
  sr: number;
  n: number;
  inp: Record<string, Float32Array>;
  out: Record<string, Float32Array>;
  connected: Record<string, boolean>;
  p: Record<string, number>;
  voice: Voice;
}

export interface ModuleImpl<S = any> {
  def: ModuleDef;
  init(sr: number): S;
  process(c: Ctx, st: S): void;
}

const audio = (name: string): PortDef => ({ name, kind: 'audio' });
const control = (name: string): PortDef => ({ name, kind: 'control' });
const gate = (name: string): PortDef => ({ name, kind: 'gate' });
const param = (name: string, min: number, max: number, def: number, extra: Partial<ParamDef> = {}): ParamDef => ({
  name,
  min,
  max,
  default: def,
  ...extra,
});

const WAVES = ['sine', 'triangle', 'saw', 'square'];
const C4 = 261.6255653;

function polyBlep(t: number, dt: number): number {
  if (t < dt) {
    t /= dt;
    return t + t - t * t - 1;
  }
  if (t > 1 - dt) {
    t = (t - 1) / dt;
    return t * t + t + t + 1;
  }
  return 0;
}

function wave(kind: number, phase: number, dt: number, pw = 0.5): number {
  switch (kind) {
    case 0:
      return Math.sin(2 * Math.PI * phase);
    case 1:
      return 4 * Math.abs(phase - Math.floor(phase + 0.5)) - 1;
    case 2:
      return 2 * phase - 1 - polyBlep(phase, dt);
    default: {
      let v = phase < pw ? 1 : -1;
      v += polyBlep(phase, dt);
      v -= polyBlep((phase + 1 - pw) % 1, dt);
      return v;
    }
  }
}

/**
 * The FM-1 front panel as a module, the patch's only input: the voice that the 27 note keys and MIDI play
 * (pitch/gate/velocity; MIDI is handled by the firmware / the browser host, not by a module) and encoders 1-4 as 0..1 values. In the browser the panel is the module's own sliders; on the
 * device the encoders feed the same outputs.
 */
const N_KNOBS = 4;
const knobNames = Array.from({ length: N_KNOBS }, (_, i) => `k${i + 1}`);

const fm1: ModuleImpl<null> = {
  def: {
    type: 'fm1',
    label: 'Main',
    inputs: [],
    outputs: [control('pitch'), gate('gate'), control('vel'), ...knobNames.map(control), gate('clock'), control('root')],
    params: [...knobNames.map((n) => param(n, 0, 1, 0.5, { step: 0.01 }))],
  },
  init: () => null,
  process(c) {
    c.out.pitch.fill(c.voice.pitch, 0, c.n);
    c.out.gate.fill(c.voice.gate, 0, c.n);
    c.out.vel.fill(c.voice.velocity, 0, c.n);
    for (const n of knobNames) c.out[n].fill(c.p[n] ?? 0, 0, c.n);
    // clock: 24 ppqn from the arpeggiator or MIDI in, a pulse of half a block per tick; nothing without a source
    const hi = c.voice.clock ? Math.ceil(c.n / 2) : 0;
    c.out.clock.fill(1, 0, hi);
    c.out.clock.fill(0, hi, c.n);
    c.out.root.fill(c.voice.root, 0, c.n);
  },
};

const osc: ModuleImpl<{ phase: number }> = {
  def: {
    type: 'osc',
    label: 'Oscillator',
    inputs: [control('pitch'), audio('pm')],
    outputs: [audio('out')],
    params: [
      param('wave', 0, 3, 0, { step: 0.05, choices: WAVES, morph: true }),
      param('pw', 0.05, 0.95, 0.5, { step: 0.01 }),
      param('coarse', -48, 48, 0, { step: 1, unit: 'st' }),
      param('fine', -100, 100, 0, { step: 1, unit: 'ct' }),
      param('pm', 0, 8, 0, { step: 0.01 }),
      param('level', 0, 1, 0.8, { step: 0.01 }),
    ],
  },
  init: () => ({ phase: 0 }),
  process(c, s) {
    const { pitch, pm } = c.inp;
    const pw = Math.min(0.95, Math.max(0.05, c.p.pw ?? 0.5));
    const base = (c.p.coarse ?? 0) / 12 + (c.p.fine ?? 0) / 1200;
    const morph = Math.min(3, Math.max(0, c.p.wave ?? 0));   // 0 sine .. 1 triangle .. 2 saw .. 3 square, crossfaded in between
    const kind = Math.min(2, Math.floor(morph));
    const mix = morph - kind;
    const idx = c.p.pm ?? 0;
    const lvl = c.p.level ?? 1;
    const out = c.out.out;
    for (let i = 0; i < c.n; i++) {
      const f = C4 * Math.pow(2, pitch[i] + base);
      const dt = Math.min(f / c.sr, 0.45);
      s.phase += dt;
      if (s.phase >= 1) s.phase -= 1;
      let ph = s.phase;
      if (idx > 0) {
        ph += (idx * pm[i]) / (2 * Math.PI);
        ph -= Math.floor(ph);
      }
      const a = wave(kind, ph, dt, pw);
      out[i] = (mix === 0 ? a : mix === 1 ? wave(kind + 1, ph, dt, pw) : a + (wave(kind + 1, ph, dt, pw) - a) * mix) * lvl;
    }
  },
};

// G2 Osc Phase Mod: a dedicated oscillator whose phase is driven by the PM
// input.  Keeping it separate from the general Oscillator makes converted G2
// patches readable and gives us a place to refine the G2 phase response.
const oscPhase: ModuleImpl<{ phase: number }> = { ...osc,
  def: {
    ...osc.def,
    type: 'osc-phase',
    label: 'Osc Phase Mod',
    inputs: osc.def.inputs.map((input) => ({ ...input })),
    outputs: osc.def.outputs.map((output) => ({ ...output })),
    params: osc.def.params.map((paramDef, i) => i === 0
      ? { ...paramDef, choices: ['sine', 'triangle', 'saw', 'square'], morph: false }
      : { ...paramDef }),
  },
  process(c, s) {
    const { pitch, pm } = c.inp;
    const base = (c.p.coarse ?? 0) / 12 + (c.p.fine ?? 0) / 1200;
    const kind = Math.min(3, Math.max(0, Math.round(c.p.wave ?? 0)));
    const depth = c.p.pm ?? 0;
    const pw = Math.min(0.95, Math.max(0.05, c.p.pw ?? 0.5));
    const lvl = c.p.level ?? 1;
    const out = c.out.out;
    for (let i = 0; i < c.n; i++) {
      const f = C4 * Math.pow(2, pitch[i] + base);
      const dt = Math.min(f / c.sr, 0.45);
      s.phase += dt;
      if (s.phase >= 1) s.phase -= 1;
      let ph = s.phase + (depth * pm[i]) / (2 * Math.PI);
      ph -= Math.floor(ph);
      out[i] = wave(kind, ph, dt, pw) * lvl;
    }
  },
};

// G2 OscShapeA: a waveform with a continuously controllable Shape amount.
// The FM-1 version keeps the common oscillator controls and uses Shape as a
// timbral fold toward a sharper/pulse-like version of the selected wave.
const oscShapeA: ModuleImpl<{ phase: number }> = { ...osc,
  def: {
    ...osc.def,
    type: 'osc-shape-a',
    label: 'Osc Shape A',
    inputs: osc.def.inputs.map((input) => ({ ...input })),
    outputs: osc.def.outputs.map((output) => ({ ...output })),
    params: osc.def.params.map((paramDef, i) => i === 1
      ? { ...paramDef, name: 'shape', min: 0, max: 1, default: 0.5, step: 0.01 }
      : i === 0 ? { ...paramDef, morph: false } : { ...paramDef }),
  },
  process(c, s) {
    const { pitch, pm } = c.inp;
    const base = (c.p.coarse ?? 0) / 12 + (c.p.fine ?? 0) / 1200;
    const kind = Math.min(3, Math.max(0, Math.round(c.p.wave ?? 0)));
    const shape = Math.min(1, Math.max(0, c.p.shape ?? 0.5));
    const depth = c.p.pm ?? 0;
    const lvl = c.p.level ?? 1;
    const out = c.out.out;
    for (let i = 0; i < c.n; i++) {
      const f = C4 * Math.pow(2, pitch[i] + base);
      const dt = Math.min(f / c.sr, 0.45);
      s.phase += dt;
      if (s.phase >= 1) s.phase -= 1;
      let ph = s.phase + (depth * pm[i]) / (2 * Math.PI);
      ph -= Math.floor(ph);
      // On the G2 Shape oscillator, Shape=50% is a square; moving upward
      // narrows the pulse (75%=25/75, 99%=1/99). This is especially audible
      // on the square selection, where waveshaping alone would do nothing.
      const pw = kind === 3 ? Math.min(0.99, Math.max(0.01, 1 - shape)) : 0.5;
      const raw = wave(kind, ph, dt, pw);
      const hard = raw < 0 ? -Math.pow(Math.abs(raw), 1 - 0.85 * shape) : Math.pow(raw, 1 - 0.85 * shape);
      out[i] = (raw * (1 - shape) + hard * shape) * lvl;
    }
  },
};

// G2 OscShapeB has a different internal waveform set from Shape A. The
// compact FM-1 interpretation shares the same shapeable core for now, but
// remains a distinct module so patches and future refinements stay compatible.
const oscShapeB: ModuleImpl<{ phase: number }> = { ...oscShapeA,
  def: {
    ...oscShapeA.def,
    type: 'osc-shape-b',
    label: 'Osc Shape B',
    inputs: oscShapeA.def.inputs.map((input) => ({ ...input })),
    outputs: oscShapeA.def.outputs.map((output) => ({ ...output })),
    params: oscShapeA.def.params.map((paramDef, i) => i === 0
      ? { ...paramDef, max: 7, choices: ['sine1', 'sine2', 'sine3', 'sine4', 'tri saw', 'double saw', 'pulse', 'sym pulse'], morph: false }
      : i === 1 ? { ...paramDef, min: 0.5, max: 0.99, default: 0.5 } : { ...paramDef }),
  },
  process(c, s) {
    const { pitch, pm } = c.inp;
    const base = (c.p.coarse ?? 0) / 12 + (c.p.fine ?? 0) / 1200;
    const kind = Math.min(7, Math.max(0, Math.round(c.p.wave ?? 0)));
    const shape = Math.min(0.99, Math.max(0.5, c.p.shape ?? 0.5));
    const depth = c.p.pm ?? 0;
    const lvl = c.p.level ?? 1;
    const out = c.out.out;
    for (let i = 0; i < c.n; i++) {
      const f = C4 * Math.pow(2, pitch[i] + base);
      const dt = Math.min(f / c.sr, 0.45);
      s.phase += dt;
      if (s.phase >= 1) s.phase -= 1;
      let ph = s.phase + (depth * pm[i]) / (2 * Math.PI);
      ph -= Math.floor(ph);
      const amount = (shape - 0.5) / 0.49;
      let v: number;
      if (kind <= 3) {
        const raw = Math.sin(2 * Math.PI * ph * (kind + 1));
        const shaped = raw < 0 ? -Math.pow(Math.abs(raw), 1 - 0.85 * amount) : Math.pow(raw, 1 - 0.85 * amount);
        v = raw * (1 - amount) + shaped * amount;
      } else if (kind === 4) {
        const tri = wave(1, ph, dt);
        const saw = wave(2, ph, dt);
        v = tri * (1 - amount) + saw * amount;
      } else if (kind === 5) {
        const offset = amount * 0.25;
        v = (wave(2, ph, dt) + wave(2, (ph + offset) % 1, dt)) * 0.5;
      } else {
        const pw = Math.min(0.99, Math.max(0.01, 1 - shape));
        v = wave(3, ph, dt, pw);
      }
      out[i] = v * lvl;
    }
  },
};

const oscDual: ModuleImpl<{ phase: number }> = {
  def: {
    type: 'osc-dual', label: 'Osc Dual',
    inputs: [control('pitch'), audio('pw'), audio('phase')],
    outputs: [audio('out')],
    params: [
      param('coarse', -48, 48, 0, { step: 1, unit: 'st' }),
      param('fine', -100, 100, 0, { step: 1, unit: 'ct' }),
      param('sqrLevel', 0, 1, 1, { step: 0.01 }),
      param('sawLevel', 0, 1, 0, { step: 0.01 }),
      param('subLevel', 0, 1, 0, { step: 0.01 }),
      param('pw', 0.01, 0.99, 0.5, { step: 0.01 }),
      param('sawPhase', -0.5, 0.5, 0, { step: 0.01 }),
      param('soft', 0, 1, 0, { step: 1, choices: ['off', 'on'] }),
    ],
  },
  init: () => ({ phase: 0 }),
  process(c, s) {
    const base = (c.p.coarse ?? 0) / 12 + (c.p.fine ?? 0) / 1200;
    const pw = c.p.pw ?? 0.5, sqr = c.p.sqrLevel ?? 1, saw = c.p.sawLevel ?? 0;
    const sub = c.p.subLevel ?? 0, phaseMod = c.p.sawPhase ?? 0, soft = c.p.soft ?? 0;
    for (let i = 0; i < c.n; i++) {
      const f = C4 * Math.pow(2, c.inp.pitch[i] + base), dt = Math.min(f / c.sr, 0.45);
      s.phase += dt; if (s.phase >= 1) s.phase -= 1;
      const pulse = wave(3, s.phase, dt, Math.min(.99, Math.max(.01, pw + (c.inp.pw[i] || 0) * .25)));
      let sh = s.phase + phaseMod + (c.inp.phase[i] || 0) * .25; sh -= Math.floor(sh);
      const sawV = wave(2, sh, dt);
      const subV = wave(3, s.phase * .5, Math.min(dt * .5, .45), .5) * (soft ? .65 : 1);
      c.out.out[i] = pulse * sqr + sawV * saw + subV * sub;
    }
  },
};

// G2 Osc B is the shapeable oscillator: its fifth waveform is DualSaw and
// the Shape control changes both pulse width and the DualSaw phase offset.
const oscB: ModuleImpl<{ phase: number }> = { ...osc,
  // Clone the definition arrays: the common pin-expansion pass appends p1/p2
  // to each module's inputs, so aliases must not share Osc A's arrays.
  def: {
    ...osc.def,
    type: 'osc-b',
    label: 'Osc B',
    inputs: osc.def.inputs.map((input) => ({ ...input })),
    outputs: osc.def.outputs.map((output) => ({ ...output })),
    params: osc.def.params.map((paramDef, i) => i === 0
      ? { ...paramDef, max: 4, step: 1, choices: ['sine', 'triangle', 'saw', 'pulse', 'dual saw'], morph: false }
      : { ...paramDef }),
  },
  process(c, s) {
    const { pitch, pm } = c.inp;
    const shape = Math.min(0.99, Math.max(0.01, c.p.pw ?? 0.5));
    const base = (c.p.coarse ?? 0) / 12 + (c.p.fine ?? 0) / 1200;
    const kind = Math.min(4, Math.max(0, Math.round(c.p.wave ?? 0)));
    const idx = c.p.pm ?? 0;
    const lvl = c.p.level ?? 1;
    const pulse = Math.min(0.5, shape <= 0.5 ? shape : 1 - shape);
    const out = c.out.out;
    for (let i = 0; i < c.n; i++) {
      const f = C4 * Math.pow(2, pitch[i] + base);
      const dt = Math.min(f / c.sr, 0.45);
      s.phase += dt;
      if (s.phase >= 1) s.phase -= 1;
      let ph = s.phase;
      if (idx > 0) {
        ph += (idx * pm[i]) / (2 * Math.PI);
        ph -= Math.floor(ph);
      }
      let a: number;
      if (kind === 3) {
        a = wave(3, ph, dt, pulse);
      } else if (kind === 4) {
        const offset = (shape - 0.5) * 0.5;
        a = (wave(2, ph, dt, 0.5) + wave(2, ph + offset - Math.floor(ph + offset), dt, 0.5)) * 0.5;
      } else {
        a = wave(kind, ph, dt, 0.5);
      }
      out[i] = a * lvl;
    }
  },
};

// G2 Osc D is the compact, preselected-waveform oscillator. Unlike the
// morphing base oscillator it selects one of six fixed waves, including the
// 25% and 10% pulse variants.
const oscD: ModuleImpl<{ phase: number }> = { ...osc,
  def: {
    ...osc.def,
    type: 'osc-d',
    label: 'Osc D',
    inputs: osc.def.inputs.map((input) => ({ ...input })),
    outputs: osc.def.outputs.map((output) => ({ ...output })),
    params: osc.def.params.map((paramDef, i) => i === 0
      ? { ...paramDef, max: 5, step: 1, choices: ['sine', 'triangle', 'saw', 'square', 'pulse 25%', 'pulse 10%'], morph: false }
      : { ...paramDef }),
  },
  process(c, s) {
    const { pitch, pm } = c.inp;
    const base = (c.p.coarse ?? 0) / 12 + (c.p.fine ?? 0) / 1200;
    const kind = Math.min(5, Math.max(0, Math.round(c.p.wave ?? 0)));
    const idx = c.p.pm ?? 0;
    const lvl = c.p.level ?? 1;
    const pw = kind === 4 ? 0.25 : kind === 5 ? 0.1 : 0.5;
    const out = c.out.out;
    for (let i = 0; i < c.n; i++) {
      const f = C4 * Math.pow(2, pitch[i] + base);
      const dt = Math.min(f / c.sr, 0.45);
      s.phase += dt;
      if (s.phase >= 1) s.phase -= 1;
      let ph = s.phase;
      if (idx > 0) {
        ph += (idx * pm[i]) / (2 * Math.PI);
        ph -= Math.floor(ph);
      }
      out[i] = wave(kind >= 4 ? 3 : kind, ph, dt, pw) * lvl;
    }
  },
};

/**
 * Chip oscillator: the sound of a classic chiptune chip. chip NES (2A03) or GB (the Game Boy's APU); shape: four pulse widths (12.5, 25, 50,
 * 75 %), the triangle of the NES (32 steps of 4 bits) or the Game Boy's wave channel (a 4-bit 32-sample sine), and the noise LFSR (15 bit,
 * or short: the NES's 93-step tap 6, the Game Boy's 7-bit mode). Nothing is band-limited and the levels are the chips' own 4-bit steps, so
 * it aliases like the originals. `arp`: the fast arpeggio of the time: the pitch cycles through a chord's notes at `speed` steps a second
 * (60 = one note per video frame), no glide. The pitch is the usual octaves input, `level` the output level.
 */
export const CHIP_CHIPS = ['NES', 'GB'];
export const CHIP_SHAPES = ['pulse 12.5%', 'pulse 25%', 'pulse 50%', 'pulse 75%', 'tri/wave', 'noise', 'noise short'];
export const CHIP_CHORDS: { name: string; notes: number[] }[] = [
  { name: 'octave', notes: [0, 12] },
  { name: 'major', notes: [0, 4, 7] },
  { name: 'minor', notes: [0, 3, 7] },
  { name: 'power', notes: [0, 7, 12] },
  { name: 'sus4', notes: [0, 5, 7] },
  { name: 'dim', notes: [0, 3, 6] },
  { name: 'maj7', notes: [0, 4, 7, 11] },
  { name: 'min7', notes: [0, 3, 7, 10] },
  { name: 'dom7', notes: [0, 4, 7, 10] },
  { name: 'major+oct', notes: [0, 4, 7, 12] },
];
/** the Game Boy's wave channel: 32 samples of 4 bits (a sine) */
export const CHIP_GB_WAVE = [8, 10, 11, 12, 13, 14, 15, 15, 15, 15, 14, 13, 12, 11, 10, 8, 7, 5, 4, 3, 2, 1, 0, 0, 0, 0, 1, 2, 3, 4, 5, 7];
/** the noise clock is this many times the pitch's frequency */
export const CHIP_NOISE_MUL = 64;
/** a 4 bit level 0..15 as a signal -1..1: (2v - 15) / 15 in Q16 steps, so the firmware gets the same numbers */
const chipLevel = (v: number): number => Math.trunc(((2 * v - 15) * 65536) / 15) / 65536;

interface ChipState {
  phase: number;
  arp: number;
  step: number;
  noiseClock: number;
  lfsr: number;
}

const chip: ModuleImpl<ChipState> = {
  def: {
    type: 'chip',
    label: 'Chip osc',
    inputs: [control('pitch')],
    outputs: [audio('out')],
    params: [
      param('chip', 0, 1, 0, { step: 1, choices: CHIP_CHIPS }),
      param('shape', 0, 6, 1, { step: 1, choices: CHIP_SHAPES }),
      param('arp', 0, 1, 0, { step: 1, toggle: true }),
      param('chord', 0, CHIP_CHORDS.length - 1, 1, { step: 1, choices: CHIP_CHORDS.map((c) => c.name) }),
      param('speed', 5, 120, 60, { step: 1, unit: 'Hz' }),
      param('coarse', -48, 48, 0, { step: 1, unit: 'st' }),
      param('fine', -100, 100, 0, { step: 1, unit: 'ct' }),
      param('level', 0, 1, 0.7, { step: 0.01 }),
    ],
  },
  init: () => ({ phase: 0, arp: 0, step: 0, noiseClock: 0, lfsr: 0x7fff }),
  process(c, s) {
    const { pitch } = c.inp;
    const gb = Math.round(c.p.chip ?? 0) === 1;
    const shape = Math.min(6, Math.max(0, Math.round(c.p.shape ?? 1)));
    const arpOn = (c.p.arp ?? 0) >= 0.5;
    const notes = CHIP_CHORDS[Math.min(CHIP_CHORDS.length - 1, Math.max(0, Math.round(c.p.chord ?? 1)))].notes;
    const speed = c.p.speed ?? 60;
    const base = (c.p.coarse ?? 0) / 12 + (c.p.fine ?? 0) / 1200;
    const lvl = c.p.level ?? 0.7;
    const out = c.out.out;
    for (let i = 0; i < c.n; i++) {
      if (arpOn) {
        s.arp += speed / c.sr;
        if (s.arp >= 1) {
          s.arp -= 1;
          s.step = (s.step + 1) % notes.length;
        }
      }
      const semis = arpOn ? notes[s.step % notes.length] : 0;
      const f = C4 * Math.pow(2, pitch[i] + base + semis / 12);
      const dt = Math.min(f / c.sr, 0.45);
      s.phase += dt;
      if (s.phase >= 1) s.phase -= 1;
      let v: number;
      if (shape <= 3) {
        v = s.phase < [0.125, 0.25, 0.5, 0.75][shape] ? 1 : -1;
      } else if (shape === 4) {
        const idx = Math.floor(s.phase * 32);
        v = gb ? chipLevel(CHIP_GB_WAVE[idx]) : chipLevel(idx < 16 ? 15 - idx : idx - 16);
      } else {
        s.noiseClock += dt * CHIP_NOISE_MUL;
        let k = Math.min(8, Math.floor(s.noiseClock));
        s.noiseClock -= Math.floor(s.noiseClock);
        while (k-- > 0) {
          const short = shape === 6;
          const fb = (s.lfsr ^ (s.lfsr >> (short && !gb ? 6 : 1))) & 1;
          s.lfsr = (s.lfsr >> 1) | (fb << 14);
          if (gb && short) s.lfsr = (s.lfsr & ~(1 << 6)) | (fb << 6);
        }
        if (s.lfsr === 0) s.lfsr = 0x7fff; // GB short mode can run into the all-zero state, which never leaves it
        v = s.lfsr & 1 ? -1 : 1;
      }
      out[i] = v * lvl;
    }
  },
};

/** Note lengths of the synced delay, shortest first (the time knob steps through them): name and length in quarter notes = num / den. */
export const DELAY_DIVS: { name: string; num: number; den: number }[] = [
  { name: '1/16T', num: 1, den: 6 },
  { name: '1/16', num: 1, den: 4 },
  { name: '1/8T', num: 1, den: 3 },
  { name: '1/16.', num: 3, den: 8 },
  { name: '1/8', num: 1, den: 2 },
  { name: '1/8.', num: 3, den: 4 },
  { name: '1/4', num: 1, den: 1 },
  { name: '3/8', num: 3, den: 2 },
  { name: '1/2', num: 2, den: 1 },
  { name: '5/8', num: 5, den: 2 },
  { name: '1/1', num: 4, den: 1 },
];
/** the clock input is the Main module's clock: 24 pulses per quarter note */
export const DELAY_CLK_PPQN = 24;

/** which note length the time knob selects when the delay is synced: its range split into DELAY_DIVS.length steps */
export function delayDivIndex(time: number, tmin: number, tmax: number): number {
  return Math.max(0, Math.min(DELAY_DIVS.length - 1, Math.round(((time - tmin) / (tmax - tmin)) * (DELAY_DIVS.length - 1))));
}

const LFO_WAVES = [...WAVES, 'S&H'];

interface LfoState {
  phase: number;
  seed: number;
  held: number;
  clkHi: boolean;
  rstHi: boolean;
  /** clk edges counted since the last cycle start (synced) */
  ticks: number;
  /** samples since the last clk edge, and the smoothed distance between edges (0 = none seen yet) */
  since: number;
  interval: number;
}

/**
 * LFO. `rate` in Hz, or, with `sync`, one cycle per note length `div` (as the delay). The clk input is a 24 ppqn clock (the
 * Main module's clock output): the cycle snaps to every n-th edge (n = 24 x the note length in quarter notes) and runs at the
 * measured clock speed in between. Without a clock (none for half a second) it runs at `bpm`. A rising edge at reset restarts
 * the cycle. S&H draws a new value at every cycle start.
 */
const lfo: ModuleImpl<LfoState> = {
  def: {
    type: 'lfo',
    label: 'LFO',
    inputs: [gate('clk'), gate('reset')],
    outputs: [control('out')],
    params: [
      param('wave', 0, 4, 0, { step: 1, choices: LFO_WAVES }),
      param('rate', 0.02, 40, 4, { unit: 'Hz', step: 0.01 }),
      param('depth', 0, 1, 1, { step: 0.01 }),
      param('sync', 0, 1, 0, { step: 1, choices: ['free', 'sync'], toggle: true }),
      param('div', 0, DELAY_DIVS.length - 1, 6, { step: 1, choices: DELAY_DIVS.map((d) => d.name) }),
      param('bpm', 40, 300, 120, { step: 1 }),
    ],
  },
  init: (sr) => ({ phase: 0, seed: 0x2545f491, held: 0, clkHi: false, rstHi: false, ticks: 0, since: sr, interval: 0 }),
  process(c, s) {
    const kind = Math.round(c.p.wave ?? 0);
    const depth = c.p.depth ?? 1;
    const sync = (c.p.sync ?? 0) >= 0.5;
    const { num, den } = DELAY_DIVS[Math.max(0, Math.min(DELAY_DIVS.length - 1, Math.round(c.p.div ?? 6)))];
    const perCycle = (24 * num) / den; // clock ticks per cycle
    const dtBpm = ((c.p.bpm ?? 120) * den) / (60 * num * c.sr);
    const dtFree = (c.p.rate ?? 1) / c.sr;
    const newCycle = (): void => {
      // sample & hold: new random value (-1..1) at every cycle start
      s.seed = (Math.imul(s.seed, 1664525) + 1013904223) >>> 0;
      s.held = s.seed / 0x80000000 - 1;
    };
    for (let i = 0; i < c.n; i++) {
      const clk = c.inp.clk[i] >= 0.5;
      const rst = c.inp.reset[i] >= 0.5;
      if (s.since < c.sr) s.since++;
      if (clk && !s.clkHi) {
        if (s.since >= c.sr / 2) s.interval = 0;
        else s.interval = s.interval > 0 ? s.interval + (s.since - s.interval) / 8 : s.since;
        s.since = 0;
        if (sync && ++s.ticks >= perCycle) {
          s.ticks = 0;
          s.phase = 0;
          newCycle();
        }
      }
      s.clkHi = clk;
      if (rst && !s.rstHi) {
        s.phase = 0;
        s.ticks = 0;
        newCycle();
      }
      s.rstHi = rst;
      const live = sync && s.interval > 0 && s.since < c.sr / 2;
      const dt = !sync ? dtFree : live ? 1 / (perCycle * s.interval) : dtBpm;
      s.phase += dt;
      if (s.phase >= 1) {
        if (live) s.phase = 1 - 1e-6; // wait for the clock's next cycle start
        else {
          s.phase -= 1;
          newCycle();
        }
      }
      c.out.out[i] = (kind === 4 ? s.held : wave(kind, s.phase, dt)) * depth;
    }
  },
};

const noise: ModuleImpl<{ seed: number }> = {
  def: { type: 'noise', label: 'Noise', inputs: [], outputs: [audio('out')], params: [param('level', 0, 1, 0.5, { step: 0.01 })] },
  init: () => ({ seed: 0x1234567 }),
  process(c, s) {
    for (let i = 0; i < c.n; i++) {
      s.seed = (Math.imul(s.seed, 1664525) + 1013904223) >>> 0;
      c.out.out[i] = ((s.seed / 0x80000000) - 1) * (c.p.level ?? 1);
    }
  },
};

const metallicNoise: ModuleImpl<{ seed: number; prev: number }> = {
  def: { type: 'metal-noise', label: 'Metallic Noise', inputs: [], outputs: [audio('out')], params: [param('level', 0, 1, 0.5, { step: 0.01 }), param('color', 0, 1, 0.5, { step: 0.01 })] },
  init: () => ({ seed: 0x12345678, prev: 0 }),
  process(c, s) {
    const level = c.p.level ?? 0.5, color = c.p.color ?? 0.5;
    for (let i = 0; i < c.n; i++) {
      s.seed ^= s.seed << 13; s.seed ^= s.seed >>> 17; s.seed ^= s.seed << 5;
      const white = ((s.seed >>> 0) / 0x80000000) - 1;
      const metallic = white - s.prev * (0.2 + color * 0.7);
      s.prev = white;
      c.out.out[i] = (white * (1 - color) + metallic * color) * level;
    }
  },
};

const constant: ModuleImpl<null> = {
  def: { type: 'const', label: 'Constant', inputs: [], outputs: [control('out')], params: [param('value', -4, 4, 0, { step: 0.01 })] },
  init: () => null,
  process(c) {
    c.out.out.fill(c.p.value ?? 0, 0, c.n);
  },
};

const transpose: ModuleImpl<null> = {
  def: {
    type: 'transpose',
    label: 'Transpose',
    inputs: [control('pitch')],
    outputs: [control('out')],
    params: [param('semi', -48, 48, 0, { step: 1, unit: 'st' }), param('fine', -100, 100, 0, { step: 1, unit: 'ct' })],
  },
  init: () => null,
  process(c) {
    const shift = (c.p.semi ?? 0) / 12 + (c.p.fine ?? 0) / 1200; // semitones and cents as a pitch CV (1 V / octave)
    for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.pitch[i] + shift;
  },
};

const scale: ModuleImpl<null> = {
  def: {
    type: 'scale',
    label: 'Scale',
    inputs: [control('in')],
    outputs: [control('out')],
    params: [param('gain', -4, 4, 1, { step: 0.01 }), param('offset', -4, 4, 0, { step: 0.01 })],
  },
  init: () => null,
  process(c) {
    for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.in[i] * (c.p.gain ?? 1) + (c.p.offset ?? 0);
  },
};

// Compact G2 Level-group utilities. They are intentionally separate from the
// existing Scale and VCA modules so converted G2 patches retain their signal
// semantics and names.
const levAmp: ModuleImpl<null> = {
  def: { type: 'lev-amp', label: 'Lev Amp', inputs: [audio('in')], outputs: [audio('out')], params: [param('gain', 0.25, 4, 1, { step: 0.01 })] },
  init: () => null,
  process(c) { for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.in[i] * (c.p.gain ?? 1); },
};

const levAdd: ModuleImpl<null> = {
  def: { type: 'lev-add', label: 'Lev Add', inputs: [audio('in'), control('offset')], outputs: [audio('out')], params: [param('amount', -1, 1, 0, { step: 0.01 })] },
  init: () => null,
  process(c) { for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.in[i] + (c.inp.offset[i] ?? 0) * (c.p.amount ?? 0); },
};

const levConv: ModuleImpl<null> = {
  def: { type: 'lev-conv', label: 'Lev Conv', inputs: [audio('in')], outputs: [audio('out')], params: [param('mode', 0, 5, 0, { step: 1, choices: ['bip', 'pos', 'neg', 'bip inv', 'pos inv', 'neg inv'] })] },
  init: () => null,
  process(c) {
    const mode = Math.round(c.p.mode ?? 0);
    for (let i = 0; i < c.n; i++) {
      const x = c.inp.in[i], pos = Math.max(0, x), neg = Math.min(0, x);
      c.out.out[i] = mode === 1 ? pos : mode === 2 ? neg : mode === 3 ? -x : mode === 4 ? -pos : mode === 5 ? -neg : x;
    }
  },
};

type LogicState = { prev: boolean; count: number; remain: number };
const gateModule: ModuleImpl<null> = {
  def: { type: 'gate', label: 'Gate', inputs: [control('in')], outputs: [control('out')], params: [param('threshold', -1, 1, 0, { step: 0.01 })] },
  init: () => null,
  process(c) { const t = c.p.threshold ?? 0; for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.in[i] > t ? 1 : 0; },
};

const logicInv: ModuleImpl<null> = {
  def: { type: 'logic-inv', label: 'Logic Inverter', inputs: [control('in')], outputs: [control('out')], params: [] },
  init: () => null,
  process(c) { for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.in[i] > 0.5 ? 0 : 1; },
};

const pulse: ModuleImpl<LogicState> = {
  def: { type: 'pulse', label: 'Pulse', inputs: [control('trig')], outputs: [control('out')], params: [param('time', 1, 1000, 10, { unit: 'ms', step: 1 })] },
  init: () => ({ prev: false, count: 0, remain: 0 }),
  process(c, s) {
    const length = Math.max(1, Math.round(c.sr * (c.p.time ?? 10) / 1000));
    for (let i = 0; i < c.n; i++) {
      const hi = c.inp.trig[i] > 0.5;
      if (hi && !s.prev) s.remain = length;
      s.prev = hi;
      c.out.out[i] = s.remain > 0 ? 1 : 0;
      if (s.remain > 0) s.remain--;
    }
  },
};

const clockDivider: ModuleImpl<LogicState> = {
  def: { type: 'clock-divider', label: 'Clock Divider', inputs: [control('clk')], outputs: [control('out')], params: [param('div', 1, 16, 2, { step: 1 })] },
  init: () => ({ prev: false, count: 0, remain: 0 }),
  process(c, s) {
    const div = Math.max(1, Math.round(c.p.div ?? 2));
    for (let i = 0; i < c.n; i++) {
      const hi = c.inp.clk[i] > 0.5;
      c.out.out[i] = 0;
      if (hi && !s.prev && ++s.count >= div) { s.count = 0; c.out.out[i] = 1; }
      s.prev = hi;
    }
  },
};

const switchModule: ModuleImpl<null> = {
  def: { type: 'switch', label: 'Switch', inputs: [audio('a'), audio('b'), control('sel')], outputs: [audio('out')], params: [] },
  init: () => null,
  process(c) { for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.sel[i] > 0.5 ? c.inp.b[i] : c.inp.a[i]; },
};

type HoldState = { held: number; prev: boolean };
const sampleHold: ModuleImpl<HoldState> = {
  def: { type: 'sample-hold', label: 'Sample/Track Hold', inputs: [audio('in'), control('trig')], outputs: [control('out')], params: [param('mode', 0, 1, 0, { step: 1, choices: ['sample', 'track'] })] },
  init: () => ({ held: 0, prev: false }),
  process(c, s) {
    const track = Math.round(c.p.mode ?? 0) >= 1;
    for (let i = 0; i < c.n; i++) {
      const hi = c.inp.trig[i] > 0.5;
      if (track ? hi : hi && !s.prev) s.held = c.inp.in[i];
      s.prev = hi;
      c.out.out[i] = s.held;
    }
  },
};

const quantizer: ModuleImpl<null> = {
  def: { type: 'quantizer', label: 'Note Quantizer', inputs: [control('in')], outputs: [control('out')], params: [param('range', 1, 127, 127, { step: 1 }), param('notes', 1, 127, 1, { step: 1 })] },
  init: () => null,
  process(c) {
    const range = Math.max(1, c.p.range ?? 127), notes = Math.max(1, Math.round(c.p.notes ?? 1));
    for (let i = 0; i < c.n; i++) c.out.out[i] = Math.round(c.inp.in[i] * 12 * range / 127 / notes) * notes / 12;
  },
};

type GlideState = { value: number };
const glide: ModuleImpl<GlideState> = {
  def: { type: 'glide', label: 'Glide', inputs: [control('in')], outputs: [control('out')], params: [param('time', 0, 2, 0.05, { unit: 's', step: 0.01 })] },
  init: () => ({ value: 0 }),
  process(c, s) {
    const time = Math.max(0, c.p.time ?? 0.05);
    const step = time > 0 ? 1 / (time * c.sr) : Infinity;
    for (let i = 0; i < c.n; i++) {
      const target = c.inp.in[i], delta = target - s.value;
      s.value += Math.abs(delta) <= step ? delta : Math.sign(delta) * step;
      c.out.out[i] = s.value;
    }
  },
};

const KEY_NOTES = ['c', 'c#', 'd', 'd#', 'e', 'f', 'f#', 'g', 'g#', 'a', 'a#', 'b'] as const;
const keyQuantizer: ModuleImpl<null> = {
  def: {
    type: 'key-quantizer', label: 'Key Quantizer', inputs: [control('in')], outputs: [control('out')],
    params: [param('range', 1, 64, 64, { step: 1 }), param('capture', 0, 1, 0, { step: 1, choices: ['closest', 'evenly'] }),
      ...KEY_NOTES.map((n, i) => param(`note-${n}`, 0, 1, [1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 0, 0][i], { toggle: true }))],
  },
  init: () => null,
  process(c) {
    const range = Math.max(1, c.p.range ?? 64), capture = Math.round(c.p.capture ?? 0);
    const selected = KEY_NOTES.map((n, i) => (c.p[`note-${n}`] ?? 0) > 0.5 ? i : -1).filter((i) => i >= 0);
    const notes = selected.length ? selected : KEY_NOTES.map((_, i) => i);
    for (let i = 0; i < c.n; i++) {
      const semis = c.inp.in[i] * 12 * range / 64;
      const octave = Math.floor(semis / 12), frac = semis - octave * 12;
      let best = notes[0], bestDist = Infinity;
      if (capture) {
        best = notes[Math.max(0, Math.min(notes.length - 1, Math.round(frac / 12 * notes.length)))];
      } else {
        for (const note of notes) for (const candidate of [note, note + 12]) {
          const d = Math.abs(candidate - frac);
          if (d < bestDist) { best = candidate; bestDist = d; }
        }
      }
      c.out.out[i] = (octave * 12 + best) / 12;
    }
  },
};

const partialQuantizer: ModuleImpl<null> = {
  def: { type: 'partial-quantizer', label: 'Partial Quantizer', inputs: [control('in')], outputs: [control('out')], params: [param('range', 1, 32, 16, { step: 1 })] },
  init: () => null,
  process(c) {
    const range = Math.max(1, Math.round(c.p.range ?? 16));
    for (let i = 0; i < c.n; i++) {
      const x = Math.max(-1, Math.min(1, c.inp.in[i]));
      const n = 1 + Math.round(Math.abs(x) * (range - 1));
      c.out.out[i] = x < 0 ? -Math.log2(n) : Math.log2(n);
    }
  },
};

type RandomState = { seed: number; value: number; target: number; phase: number };
const random: ModuleImpl<RandomState> = {
  def: {
    type: 'random', label: 'Random', inputs: [], outputs: [control('out')],
    params: [param('rate', 0.1, 40, 2, { unit: 'Hz', step: 0.1 }), param('depth', 0, 1, 1, { step: 0.01 })],
  },
  init: () => ({ seed: 0x3c6ef35f, value: 0, target: 0, phase: 1 }),
  process(c, s) {
    const rate = Math.max(0.1, c.p.rate ?? 2), depth = c.p.depth ?? 1;
    const step = rate / c.sr;
    const next = (): number => {
      s.seed = (Math.imul(s.seed, 1664525) + 1013904223) >>> 0;
      return s.seed / 0x80000000 - 1;
    };
    for (let i = 0; i < c.n; i++) {
      if (s.phase >= 1) {
        s.value = s.target;
        s.target = next();
        s.phase -= 1;
      }
      c.out.out[i] = (s.value + (s.target - s.value) * s.phase) * depth;
      s.phase += step;
    }
  },
};

type RandomClockedState = { seed: number; held: number; prev: boolean };
const randomClocked: ModuleImpl<RandomClockedState> = {
  def: {
    type: 'random-clocked', label: 'Clocked Random', inputs: [control('trig')], outputs: [control('out')],
    params: [param('depth', 0, 1, 1, { step: 0.01 }), param('offset', -1, 1, 0, { step: 0.01 })],
  },
  init: () => ({ seed: 0x9e3779b9, held: 0, prev: false }),
  process(c, s) {
    const depth = c.p.depth ?? 1, offset = c.p.offset ?? 0;
    for (let i = 0; i < c.n; i++) {
      const hi = c.inp.trig[i] > 0.5;
      if (hi && !s.prev) {
        s.seed = (Math.imul(s.seed, 1664525) + 1013904223) >>> 0;
        s.held = offset + (s.seed / 0x80000000 - 1) * depth;
      }
      s.prev = hi;
      c.out.out[i] = Math.max(-1, Math.min(1, s.held));
    }
  },
};

type LogicDelayState = { prev: boolean; out: number; remain: number; pending: number };
const logicDelay: ModuleImpl<LogicDelayState> = {
  def: {
    type: 'logic-delay', label: 'Logic Delay', inputs: [control('in')], outputs: [control('out')],
    params: [param('mode', 0, 2, 0, { step: 1, choices: ['positive', 'negative', 'cycle'] }), param('time', 0.0001, 1, 0.1, { unit: 's', step: 0.001 })],
  },
  init: () => ({ prev: false, out: 0, remain: 0, pending: 0 }),
  process(c, s) {
    const mode = Math.round(c.p.mode ?? 0), delay = Math.max(1, Math.round((c.p.time ?? 0.1) * c.sr));
    for (let i = 0; i < c.n; i++) {
      const hi = c.inp.in[i] > 0.5;
      const rising = hi && !s.prev, falling = !hi && s.prev;
      const schedule = mode === 2 ? rising || falling : mode === 0 ? rising : falling;
      if (schedule && s.remain <= 0) { s.remain = delay; s.pending = hi ? 1 : 0; }
      if (s.remain > 0 && --s.remain === 0) s.out = s.pending;
      if (mode === 0 && falling && s.remain <= 0) s.out = 0;
      if (mode === 1 && rising && s.remain <= 0) s.out = 1;
      s.prev = hi;
      c.out.out[i] = s.out;
    }
  },
};

type CounterState = { prev: boolean; reset: boolean; count: number };
const counterOutputs = Array.from({ length: 8 }, (_, i) => control(`q${i + 1}`));
const counter8: ModuleImpl<CounterState> = {
  def: { type: 'counter8', label: '8 Counter', inputs: [control('clk'), control('rst')], outputs: counterOutputs, params: [] },
  init: () => ({ prev: false, reset: false, count: 0 }),
  process(c, s) {
    for (let i = 0; i < c.n; i++) {
      const hi = c.inp.clk[i] > 0.5, rst = c.inp.rst[i] > 0.5;
      if (rst) s.count = 0;
      else if (hi && !s.prev) s.count = (s.count + 1) & 255;
      s.prev = hi; s.reset = rst;
      for (let b = 0; b < 8; b++) c.out[`q${b + 1}`][i] = (s.count >> b) & 1;
    }
  },
};

const binaryCounter: ModuleImpl<CounterState> = {
  def: { type: 'binary-counter', label: 'Binary Counter', inputs: [control('clk'), control('rst')], outputs: counterOutputs, params: [] },
  init: () => ({ prev: false, reset: false, count: 0 }),
  process(c, s) {
    for (let i = 0; i < c.n; i++) {
      const hi = c.inp.clk[i] > 0.5, rst = c.inp.rst[i] > 0.5;
      if (rst) s.count = 0;
      else if (hi && !s.prev) s.count = (s.count + 1) & 255;
      s.prev = hi; s.reset = rst;
      for (let b = 0; b < 8; b++) c.out[`q${b + 1}`][i] = (s.count >> b) & 1;
    }
  },
};

type SeqEventState = { prev: boolean; index: number; value: number };
const seqEvent: ModuleImpl<SeqEventState> = {
  def: {
    type: 'seq-event', label: 'Seq Event', inputs: [control('clk'), control('reset')], outputs: [control('value'), control('gate'), control('eoc')],
    params: [param('length', 1, 16, 16, { step: 1 }), param('loop', 0, 1, 1, { step: 1, choices: ['one-shot', 'loop'], toggle: true }),
      ...Array.from({ length: 16 }, (_, i) => param(`step-${i + 1}`, 0, 1, 0, { step: 0.01 }))],
  },
  init: () => ({ prev: false, index: 0, value: 0 }),
  process(c, s) {
    const length = Math.max(1, Math.min(16, Math.round(c.p.length ?? 16))), looping = (c.p.loop ?? 1) >= 0.5;
    for (let i = 0; i < c.n; i++) {
      const hi = c.inp.clk[i] > 0.5, reset = c.inp.reset[i] > 0.5;
      let gate = 0, eoc = 0;
      if (reset) { s.index = 0; s.value = c.p[`step-1`] ?? 0; }
      else if (hi && !s.prev) {
        s.value = c.p[`step-${s.index + 1}`] ?? 0; gate = 1;
        if (s.index + 1 >= length) { eoc = 1; s.index = looping ? 0 : length - 1; }
        else s.index++;
      }
      s.prev = hi;
      c.out.value[i] = s.value; c.out.gate[i] = gate; c.out.eoc[i] = eoc;
    }
  },
};

type ZeroCrossState = { prev: number };
const zeroCrossing: ModuleImpl<ZeroCrossState> = {
  def: { type: 'zero-crossing', label: 'Zero Crossing', inputs: [audio('in')], outputs: [control('pulse')], params: [param('threshold', 0, 1, 0.02, { step: 0.01 })] },
  init: () => ({ prev: 0 }),
  process(c, s) {
    const threshold = c.p.threshold ?? 0.02;
    for (let i = 0; i < c.n; i++) {
      const x = c.inp.in[i], pulse = x >= threshold && s.prev < threshold ? 1 : 0;
      s.prev = x; c.out.pulse[i] = pulse;
    }
  },
};

type PitchTrackState = { prev: number; samples: number; period: number; pitch: number; age: number };
const pitchTracker: ModuleImpl<PitchTrackState> = {
  def: {
    type: 'pitch-tracker', label: 'Pitch Tracker', inputs: [audio('in')], outputs: [control('pitch'), gate('gate')],
    params: [param('threshold', 0, 1, 0.02, { step: 0.01 }), param('min-hz', 20, 1000, 50, { unit: 'Hz', step: 1 }), param('max-hz', 100, 4000, 1000, { unit: 'Hz', step: 1 })],
  },
  init: (sr) => ({ prev: 0, samples: 0, period: sr / 261.6255653, pitch: 0, age: sr }),
  process(c, s) {
    const threshold = c.p.threshold ?? 0.02;
    const minHz = Math.max(1, c.p['min-hz'] ?? 50), maxHz = Math.max(minHz, c.p['max-hz'] ?? 1000);
    const lo = c.sr / maxHz, hi = c.sr / minHz;
    for (let i = 0; i < c.n; i++) {
      const x = c.inp.in[i], crossing = x >= threshold && s.prev < threshold;
      s.samples++; s.age++;
      if (crossing) {
        if (s.samples >= lo && s.samples <= hi) {
          s.period += (s.samples - s.period) * 0.25;
          s.pitch = Math.log2((c.sr / s.period) / 261.6255653);
          s.age = 0;
        }
        s.samples = 0;
      }
      s.prev = x;
      c.out.pitch[i] = s.pitch;
      c.out.gate[i] = s.age < c.sr * 0.1 ? 1 : 0;
    }
  },
};

const levelMultiplier: ModuleImpl<null> = {
  def: { type: 'level-multiplier', label: 'Level Multiplier', inputs: [audio('in'), control('amount')], outputs: [audio('out')], params: [param('gain', 0, 2, 1, { step: 0.01 })] },
  init: () => null,
  process(c) {
    const gain = c.p.gain ?? 1;
    for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.in[i] * c.inp.amount[i] * gain;
  },
};

const modulator: ModuleImpl<null> = {
  def: { type: 'modulator', label: 'Modulator', inputs: [audio('carrier'), audio('mod')], outputs: [audio('out')], params: [param('depth', 0, 1, 1, { step: 0.01 }), param('offset', -1, 1, 0, { step: 0.01 })] },
  init: () => null,
  process(c) {
    const depth = c.p.depth ?? 1, offset = c.p.offset ?? 0;
    for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.carrier[i] * (offset + c.inp.mod[i] * depth);
  },
};

type EnvelopeFollowerState = { value: number };
const envelopeFollower: ModuleImpl<EnvelopeFollowerState> = {
  def: {
    type: 'envelope-follower', label: 'Envelope Follower', inputs: [audio('in')], outputs: [control('env')],
    params: [param('attack', 0.001, 1, 0.01, { unit: 's', step: 0.001 }), param('release', 0.001, 2, 0.2, { unit: 's', step: 0.001 }), param('gain', 0, 4, 1, { step: 0.01 })],
  },
  init: () => ({ value: 0 }),
  process(c, s) {
    const attack = 1 - Math.exp(-4.6 / Math.max(1, (c.p.attack ?? 0.01) * c.sr));
    const release = 1 - Math.exp(-4.6 / Math.max(1, (c.p.release ?? 0.2) * c.sr));
    const gain = c.p.gain ?? 1;
    for (let i = 0; i < c.n; i++) {
      const target = Math.min(1, Math.abs(c.inp.in[i]) * gain);
      s.value += (target - s.value) * (target > s.value ? attack : release);
      c.out.env[i] = s.value;
    }
  },
};

interface AdsrState {
  stage: 0 | 1 | 2 | 3 | 4; // idle, attack, decay, sustain, release
  v: number;
  prev: number;
}

const adsr: ModuleImpl<AdsrState> = {
  def: {
    type: 'adsr',
    label: 'ADSR',
    inputs: [gate('gate')],
    outputs: [control('env')],
    params: [
      param('a', 0.001, 5, 0.01, { unit: 's', step: 0.001 }),
      param('d', 0.001, 5, 0.2, { unit: 's', step: 0.001 }),
      param('s', 0, 1, 0.6, { step: 0.01 }),
      param('r', 0.001, 8, 0.3, { unit: 's', step: 0.001 }),
    ],
  },
  init: () => ({ stage: 0, v: 0, prev: 0 }),
  process(c, s) {
    const rate = (t: number) => 1 - Math.exp(-4.6 / Math.max(t * c.sr, 1)); // reaches ~99% in t seconds
    const ad = rate(c.p.d ?? 0.2);
    const ar = rate(c.p.r ?? 0.3);
    const aInc = 1 / Math.max((c.p.a ?? 0.01) * c.sr, 1);
    const sus = c.p.s ?? 0.6;
    for (let i = 0; i < c.n; i++) {
      const g = c.inp.gate[i] > 0.5 ? 1 : 0;
      if (g && !s.prev) s.stage = 1;
      else if (!g && s.prev) s.stage = 4;
      s.prev = g;
      switch (s.stage) {
        case 1:
          s.v += aInc;
          if (s.v >= 1) {
            s.v = 1;
            s.stage = 2;
          }
          break;
        case 2:
          s.v += (sus - s.v) * ad;
          if (Math.abs(s.v - sus) < 1e-4) s.stage = 3;
          break;
        case 3:
          s.v = sus;
          break;
        case 4:
          s.v -= s.v * ar;
          if (s.v < 1e-4) {
            s.v = 0;
            s.stage = 0;
          }
          break;
      }
      c.out.env[i] = s.v;
    }
  },
};

interface EnvMultiState { stage: number; v: number; prev: number; }

const envMulti: ModuleImpl<EnvMultiState> = {
  def: {
    type: 'env-multi', label: 'Envelope Multi', inputs: [gate('gate')], outputs: [control('env')],
    params: [1, 2, 3, 4].flatMap((n) => [
      param(`l${n}`, 0, 1, n === 1 ? 1 : 0.6, { step: 0.01 }),
      param(`t${n}`, 0.001, 5, 0.2, { unit: 's', step: 0.001 }),
    ]),
  },
  init: () => ({ stage: 0, v: 0, prev: 0 }),
  process(c, s) {
    for (let i = 0; i < c.n; i++) {
      const g = c.inp.gate[i] > 0.5 ? 1 : 0;
      if (g && !s.prev) { s.stage = 1; s.v = 0; }
      else if (!g && s.prev) { s.stage = 0; s.v = 0; }
      s.prev = g;
      if (s.stage > 0) {
        const n = s.stage;
        const target = c.p[`l${n}`] ?? 0;
        const time = c.p[`t${n}`] ?? 0.2;
        s.v += (target - s.v) * (1 - Math.exp(-4.6 / Math.max(time * c.sr, 1)));
        if (Math.abs(target - s.v) < 1e-4 && s.stage < 4) s.stage++;
      }
      c.out.env[i] = s.v;
    }
  },
};

// G2-labelled variants keep the proven FM-1-safe core and protocol while
// exposing the waveform sets used by the three G2 front-panel variants. The
// DSP remains deliberately conservative until the extra phase/sync outputs
// can be added without changing the FM-1 patch wire format.
const g2LfoA: ModuleImpl<LfoState> = {
  ...lfo,
  def: {
    ...lfo.def,
    inputs: lfo.def.inputs.map((i) => ({ ...i })),
    params: lfo.def.params.map((p, i) => i === 0 ? { ...p, max: 5, choices: ['sine', 'triangle', 'sawtooth', 'square', 'random steps', 'random'] } : { ...p }),
    type: 'g2-lfo-a', label: 'G2 LFO A',
  },
};
const g2LfoB: ModuleImpl<LfoState> = {
  ...lfo,
  def: {
    ...lfo.def,
    inputs: lfo.def.inputs.map((i) => ({ ...i })),
    params: lfo.def.params.map((p, i) => i === 0 ? { ...p, choices: ['sine', 'triangle', 'sawtooth', 'square'] } : { ...p }),
    type: 'g2-lfo-b', label: 'G2 LFO B', preview: 'wave',
  },
};
const g2LfoC: ModuleImpl<LfoState> = {
  ...lfo,
  def: {
    ...lfo.def,
    inputs: lfo.def.inputs.map((i) => ({ ...i })),
    params: lfo.def.params.map((p, i) => i === 0 ? { ...p, max: 5, choices: ['sine', 'triangle', 'sawtooth', 'square', 'random steps', 'random'] } : { ...p }),
    type: 'g2-lfo-c', label: 'G2 LFO C', hint: 'Rate modulation: connect a source to p1 or assign p1/p2 to rate in the matrix.',
  },
};
const g2Adsr: ModuleImpl<AdsrState> = { ...adsr, def: { ...adsr.def, inputs: adsr.def.inputs.map((i) => ({ ...i })), type: 'g2-adsr', label: 'G2 ADSR' } };
const g2EnvMulti: ModuleImpl<EnvMultiState> = { ...envMulti, def: { ...envMulti.def, inputs: envMulti.def.inputs.map((i) => ({ ...i })), type: 'g2-env-multi', label: 'G2 Envelope Multi' } };

const vca: ModuleImpl<null> = {
  def: {
    type: 'vca',
    label: 'VCA',
    inputs: [audio('in'), control('cv')],
    outputs: [audio('out')],
    params: [param('gain', 0, 2, 1, { step: 0.01 })],
  },
  init: () => null,
  process(c) {
    const open = !c.connected.cv;
    for (let i = 0; i < c.n; i++) c.out.out[i] = c.inp.in[i] * (open ? 1 : c.inp.cv[i]) * (c.p.gain ?? 1);
  },
};

/** soft clipper inspired by the G2 Overdrive block; amount is dry/wet drive. */
const overdrive: ModuleImpl<null> = {
  def: {
    type: 'overdrive',
    label: 'Overdrive',
    inputs: [audio('in')],
    outputs: [audio('out')],
    params: [param('amount', 0, 1, 0, { step: 0.01 })],
  },
  init: () => null,
  process(c) {
    const amount = Math.min(1, Math.max(0, c.p.amount ?? 0));
    const drive = 1 + amount * 15;
    const norm = Math.tanh(drive);
    for (let i = 0; i < c.n; i++) {
      const dry = c.inp.in[i];
      const wet = Math.tanh(dry * drive) / norm;
      c.out.out[i] = dry * (1 - amount) + wet * amount;
    }
  },
};

/** waveshaper: drive into a soft clip (tanh), a hard clip or a wavefolder; amount 0 = dry */
const shaper: ModuleImpl<null> = {
  def: {
    type: 'shaper',
    label: 'Waveshaper',
    inputs: [audio('in')],
    outputs: [audio('out')],
    params: [
      param('amount', 0, 1, 0, { step: 0.01 }),
      param('mode', 0, 2, 0, { step: 1, choices: ['soft', 'hard', 'fold'] }),
    ],
  },
  init: () => null,
  process(c) {
    const amount = Math.min(1, Math.max(0, c.p.amount ?? 0));
    const mode = Math.round(Math.min(2, Math.max(0, c.p.mode ?? 0)));
    const drive = 1 + amount * 15;
    const norm = mode === 0 ? Math.tanh(drive) : 1;
    for (let i = 0; i < c.n; i++) {
      const dry = c.inp.in[i];
      const x = dry * drive;
      let wet: number;
      if (mode === 0) wet = Math.tanh(x) / norm;
      else if (mode === 1) wet = Math.max(-1, Math.min(1, x)) / norm;
      else {
        // triangle fold: the signal folds back into -1..1 each time it passes the edges
        let y = ((x + 1) % 4 + 4) % 4;
        wet = (y <= 2 ? y : 4 - y) - 1;
      }
      c.out.out[i] = dry * (1 - amount) + wet * amount;
    }
  },
};

/** chorus: a short modulated delay (sine LFO) mixed with the dry signal */
interface ChorusState { buf: Float32Array; w: number; ph: number }
const chorus: ModuleImpl<ChorusState> = {
  def: {
    type: 'chorus',
    label: 'Chorus',
    inputs: [audio('in')],
    outputs: [audio('out')],
    params: [
      param('rate', 0.05, 5, 0.8, { unit: 'Hz', step: 0.01 }),
      param('depth', 0, 1, 0.5, { step: 0.01 }),
      param('mix', 0, 1, 0.5, { step: 0.01 }),
    ],
  },
  init: (sr) => ({ buf: new Float32Array(Math.round(sr * 0.05)), w: 0, ph: 0 }),
  process(c, s) {
    const len = s.buf.length;
    const rate = Math.min(5, Math.max(0.05, c.p.rate ?? 0.8));
    const depth = Math.min(1, Math.max(0, c.p.depth ?? 0.5));
    const mix = Math.min(1, Math.max(0, c.p.mix ?? 0.5));
    const base = c.sr * 0.015; // 15 ms centre delay
    const swing = c.sr * 0.007 * depth; // up to 7 ms either side
    const step = (2 * Math.PI * rate) / c.sr;
    for (let i = 0; i < c.n; i++) {
      s.buf[s.w] = c.inp.in[i];
      const d = base + swing * Math.sin(s.ph);
      let r = s.w - d;
      while (r < 0) r += len;
      const i0 = Math.floor(r);
      const frac = r - i0;
      const a = s.buf[i0 % len];
      const b = s.buf[(i0 + 1) % len];
      const wet = a + (b - a) * frac;
      c.out.out[i] = c.inp.in[i] * (1 - mix) + wet * mix;
      s.w = (s.w + 1) % len;
      s.ph += step;
      if (s.ph > 2 * Math.PI) s.ph -= 2 * Math.PI;
    }
  },
};

/** state variable filter, two stages: stage 1 (12 dB) gives lp12 / bp / hp, stage 2 takes lp12 and adds the other 12 dB (lp24) */
const filter: ModuleImpl<{ ic1: number; ic2: number; jc1: number; jc2: number }> = {
  def: {
    type: 'filter',
    label: 'Filter',
    inputs: [audio('in'), control('cv'), control('morph')],
    outputs: [audio('lp24'), audio('lp12'), audio('bp'), audio('hp'), audio('mix')],
    params: [
      param('cutoff', 20, 16000, 1200, { unit: 'Hz', step: 1, log: true, bend: true }),
      param('res', 0, 1, 0.2, { step: 0.01 }),
      param('cvamt', 0, 4, 1, { unit: 'oct', step: 0.01 }),
      param('track', 0, 1, 0, { step: 1, choices: ['off', 'on'], toggle: true }),
      param('morph', 0, 1, 0, { step: 0.01 }),
    ],
  },
  init: () => ({ ic1: 0, ic2: 0, jc1: 0, jc2: 0 }),
  process(c, s) {
    const k = 2 - 1.98 * (c.p.res ?? 0);
    const k2 = Math.SQRT2; // stage 2 is damped (Q 0.7): the resonance peak comes from stage 1 alone
    const tr = (c.p.track ?? 0) >= 0.5 ? c.voice.pitch : 0; // keyboard tracking: the cutoff follows the played pitch 1 octave per octave (C4 = the cutoff as set)
    for (let i = 0; i < c.n; i++) {
    const fc = Math.min((c.p.cutoff ?? 1000) * Math.pow(2, c.inp.cv[i] * (c.p.cvamt ?? 1) + tr), c.sr * 0.45);
      const g = Math.tan((Math.PI * fc) / c.sr);
      const a1 = 1 / (1 + g * (g + k));
      const a2 = g * a1;
      const a3 = g * a2;
      const v0 = c.inp.in[i];
      const v3 = v0 - s.ic2;
      const v1 = a1 * s.ic1 + a2 * v3;
      const v2 = s.ic2 + a2 * s.ic1 + a3 * v3;
      s.ic1 = 2 * v1 - s.ic1;
      s.ic2 = 2 * v2 - s.ic2;
      const hp = v0 - k * v1 - v2;
      const b1 = 1 / (1 + g * (g + k2));
      const b2 = g * b1;
      const b3 = g * b2;
      const w3 = v2 - s.jc2;
      const w1 = b1 * s.jc1 + b2 * w3;
      const w2 = s.jc2 + b2 * s.jc1 + b3 * w3;
      s.jc1 = 2 * w1 - s.jc1;
      s.jc2 = 2 * w2 - s.jc2;
      const m = Math.min(1, Math.max(0, (c.p.morph ?? 0) + c.inp.morph[i]));
      c.out.lp12[i] = v2;
      c.out.bp[i] = v1;
      c.out.hp[i] = hp;
      c.out.lp24[i] = w2;
      c.out.mix[i] = w2 + (hp - w2) * m; // morph 0 = 24 dB low pass, 1 = high pass
    }
  },
};

type G2FilterState = { lp1: number; lp2: number; bp: number };
const g2FilterParams = [
  param('cutoff', 20, 16000, 1200, { unit: 'Hz', step: 1, log: true, bend: true }),
  param('res', 0, 1, 0.2, { step: 0.01 }),
  param('slope', 0, 5, 3, { step: 1, choices: ['6', '12', '18', '24', '30', '36'] }),
  param('track', 0, 1, 0, { step: 1, choices: ['off', 'on'], toggle: true }),
];

function g2Cutoff(c: Ctx, i: number): number {
  const tr = (c.p.track ?? 0) >= 0.5 ? c.voice.pitch : 0;
  return Math.min((c.p.cutoff ?? 1000) * Math.pow(2, c.inp.cv[i] + tr), c.sr * 0.45);
}

function g2OnePole(x: number, y: number, g: number): number { return y + g * (x - y); }

const g2Filter: ModuleImpl<G2FilterState> = {
  def: { type: 'g2-filter', label: 'G2 Filter', inputs: [audio('in'), control('cv')], outputs: [audio('out')], params: g2FilterParams },
  init: () => ({ lp1: 0, lp2: 0, bp: 0 }),
  process(c, s) {
    for (let i = 0; i < c.n; i++) {
      const g = Math.min(1, 2 * Math.PI * g2Cutoff(c, i) / c.sr), x = c.inp.in[i];
      const stages = Math.round(c.p.slope ?? 3) + 1;
      const resonance = Math.min(0.95, Math.max(0, c.p.res ?? 0) * 0.95);
      let y = x - s.lp2 * resonance;
      for (let k = 0; k < stages; k++) y = g2OnePole(y, k === 0 ? s.lp1 : s.lp2, g / (1 + (c.p.res ?? 0) * 0.35));
      s.lp1 = g2OnePole(x, s.lp1, g); s.lp2 = g2OnePole(s.lp1, s.lp2, g);
      c.out.out[i] = y;
    }
  },
};

const g2Hpf: ModuleImpl<G2FilterState> = {
  def: { type: 'g2-hpf', label: 'G2 HPF', inputs: [audio('in'), control('cv')], outputs: [audio('out')], params: g2FilterParams },
  init: () => ({ lp1: 0, lp2: 0, bp: 0 }),
  process(c, s) {
    for (let i = 0; i < c.n; i++) {
      const g = Math.min(1, 2 * Math.PI * g2Cutoff(c, i) / c.sr), x = c.inp.in[i];
      const resonance = Math.min(0.95, Math.max(0, c.p.res ?? 0) * 0.95);
      const driven = x - s.lp2 * resonance;
      s.lp1 = g2OnePole(driven, s.lp1, g); s.lp2 = g2OnePole(s.lp1, s.lp2, g);
      const stages = Math.round(c.p.slope ?? 3) + 1;
      let low = s.lp2;
      for (let k = 2; k < stages; k++) low = g2OnePole(low, s.lp2, g);
      c.out.out[i] = x - low;
    }
  },
};

const g2Mmf: ModuleImpl<G2FilterState> = {
  def: { type: 'g2-mmf', label: 'G2 MMF', inputs: [audio('in'), control('cv'), control('res')], outputs: [audio('hp'), audio('bp'), audio('lp')], params: g2FilterParams },
  init: () => ({ lp1: 0, lp2: 0, bp: 0 }),
  process(c, s) {
    for (let i = 0; i < c.n; i++) {
      const g = Math.min(1, 2 * Math.PI * g2Cutoff(c, i) / c.sr), x = c.inp.in[i];
      const damp = Math.max(0.05, 1 - (c.p.res ?? 0) * 0.92 - (c.inp.res[i] ?? 0) * 0.25);
      const hp = x - s.lp1 - s.bp * damp;
      s.bp += g * hp; s.lp1 += g * s.bp; s.lp2 = s.lp1;
      c.out.hp[i] = hp; c.out.bp[i] = s.bp; c.out.lp[i] = s.lp2;
    }
  },
};

// G2 Filter Classic: a deliberately compact, warmer two-pole ladder-style
// low-pass. It keeps the G2's resonant character while using only the same two
// state variables as the other FM-1 filter variants. The slope selector adds
// one final pole for 18/24 dB without allocating extra per-voice state.
const g2Classic: ModuleImpl<G2FilterState> = {
  def: { type: 'g2-classic', label: 'G2 Classic', inputs: [audio('in'), control('cv')], outputs: [audio('out')], params: [
  param('cutoff', 20, 16000, 1200, { unit: 'Hz', step: 1, log: true, bend: true }),
    param('res', 0, 1, 0.2, { step: 0.01 }),
    param('slope', 0, 2, 2, { step: 1, choices: ['12', '18', '24'] }),
    param('track', 0, 1, 0, { step: 1, choices: ['off', 'on'], toggle: true }),
  ] },
  init: () => ({ lp1: 0, lp2: 0, bp: 0 }),
  process(c, s) {
    for (let i = 0; i < c.n; i++) {
      const fc = g2Cutoff(c, i);
      const g = Math.min(1, 2 * Math.PI * fc / c.sr);
      const res = Math.min(0.96, Math.max(0, c.p.res ?? 0) * 0.96);
      // Mild saturation in the feedback path gives the classic filter a
      // softer resonance than the neutral G2 low-pass approximation.
      const driven = Math.tanh((c.inp.in[i] - s.lp2 * res) * (1 + res * 1.5));
      s.lp1 += g * (driven - s.lp1);
      s.lp2 += g * (s.lp1 - s.lp2);
      let y = s.lp2;
      if ((c.p.slope ?? 2) >= 1) y += g * (s.lp2 - y);
      if ((c.p.slope ?? 2) >= 2) y += g * (s.lp2 - y);
      c.out.out[i] = y;
    }
  },
};

const g2Cmb: ModuleImpl<{ buf: Float32Array; w: number }> = {
  def: { type: 'g2-cmb', label: 'CMB2', inputs: [audio('in')], outputs: [audio('out')], params: [
    param('time', 1, 1000, 35, { unit: 'ms', step: 1 }),
    param('feedback', 0, 0.98, 0.65, { step: 0.01 }),
    param('damping', 0, 1, 0.2, { step: 0.01 }),
  ] },
  init: (sr) => ({ buf: new Float32Array(Math.max(64, Math.round(sr * 1.0))), w: 0 }),
  process(c, s) {
    const d = Math.max(1, Math.min(s.buf.length - 1, Math.round(c.sr * (c.p.time ?? 35) / 1000)));
    const fb = Math.min(0.98, Math.max(0, c.p.feedback ?? 0.65));
    const damp = Math.min(1, Math.max(0, c.p.damping ?? 0.2));
    for (let i = 0; i < c.n; i++) {
      const r = (s.w - d + s.buf.length) % s.buf.length;
      const delayed = s.buf[r];
      const filtered = delayed * (1 - damp) + (i ? s.buf[(r + s.buf.length - 1) % s.buf.length] : delayed) * damp;
      s.buf[s.w] = c.inp.in[i] + filtered * fb;
      c.out.out[i] = delayed;
      s.w = (s.w + 1) % s.buf.length;
    }
  },
};

const g2CmbFilter: ModuleImpl<{ buf: Float32Array; w: number }> = {
  def: { type: 'g2-cmb-filter', label: 'G2 CMB', inputs: [audio('in'), control('pitch'), control('fb')], outputs: [audio('out')], params: [
    param('freq', 20, 16000, 330, { unit: 'Hz', step: 1, log: true }),
    param('freqM', 0, 1, 0, { step: 0.01 }),
    param('kbt', 0, 4, 0, { step: 1, choices: ['off', '25%', '50%', '75%', '100%'] }),
    param('fb', -1, 1, 0, { step: 0.01 }),
    param('fbMod', 0, 1, 0, { step: 0.01 }),
    param('type', 0, 2, 0, { step: 1, choices: ['notch', 'peak', 'deep'] }),
    param('lev', 0, 1, 1, { step: 0.01 }),
  ] },
  init: (sr) => ({ buf: new Float32Array(Math.max(64, Math.round(sr / 20) + 2)), w: 0 }),
  process(c, s) {
    for (let i = 0; i < c.n; i++) {
      const tracking = (c.p.kbt ?? 0) * 0.25 * c.voice.pitch;
      const hz = Math.min(16000, Math.max(20, (c.p.freq ?? 330) * Math.pow(2, tracking + (c.inp.pitch[i] ?? 0) * (c.p.freqM ?? 0))));
      const d = Math.max(1, Math.min(s.buf.length - 1, Math.round(c.sr / hz)));
      const r = (s.w - d + s.buf.length) % s.buf.length;
      const delayed = s.buf[r];
      const fb = Math.max(-1, Math.min(1, (c.p.fb ?? 0) + (c.inp.fb[i] ?? 0) * (c.p.fbMod ?? 0)));
      const input = c.inp.in[i] * (c.p.lev ?? 1);
      const mode = Math.round(c.p.type ?? 0);
      const y = mode === 0 ? input - delayed * Math.abs(fb) : mode === 1 ? input + delayed * Math.abs(fb) : input + delayed * fb;
      s.buf[s.w] = input + delayed * fb;
      c.out.out[i] = y;
      s.w = (s.w + 1) % s.buf.length;
    }
  },
};

const mixer: ModuleImpl<null> = {
  def: {
    type: 'mixer',
    label: 'Mixer 4',
    inputs: [audio('in1'), audio('in2'), audio('in3'), audio('in4')],
    outputs: [audio('out')],
    params: [1, 2, 3, 4].map((n) => param(`l${n}`, 0, 1, 0.7, { step: 0.01 })),
  },
  init: () => null,
  process(c) {
    for (let i = 0; i < c.n; i++) {
      c.out.out[i] =
        c.inp.in1[i] * (c.p.l1 ?? 0) + c.inp.in2[i] * (c.p.l2 ?? 0) + c.inp.in3[i] * (c.p.l3 ?? 0) + c.inp.in4[i] * (c.p.l4 ?? 0);
    }
  },
};

interface DelayState {
  buf: Float32Array;
  w: number;
  /** clock tempo: sample counter, the last 24 pulse times, pulses seen, previous level, samples per quarter note */
  t: number;
  ring: Float64Array;
  seen: number;
  prev: boolean;
  beat: number;
}

/**
 * Delay. free: `time` in ms; sync: `time` picks a note length (DELAY_DIVS) at the tempo of the `clk` input (the Main module's
 * clock; 120 bpm until 24 pulses have come in). The tempo is the time of the last 24 pulses, smoothed. Ping-pong splits the
 * one buffer in two halves (A, B): the input enters A, A's echo goes to B, B's back to A, so the echoes alternate out
 * (left) and r (right), each with feedback `fb`; the dry/wet `mix` applies to both. Each half is at most half the buffer, so
 * the delay time is limited to about 525 ms then. Without ping-pong r is the same as out.
 */
const delay: ModuleImpl<DelayState> = {
  def: {
    type: 'delay',
    label: 'Delay',
    inputs: [audio('in'), gate('clk')],
    outputs: [audio('out'), audio('r')],
    params: [
      param('time', 1, 1000, 250, { unit: 'ms', step: 1, altText: { when: 'sync', text: (v) => DELAY_DIVS[delayDivIndex(v, 1, 1000)].name } }),
      param('fb', 0, 0.95, 0.4, { step: 0.01 }),
      param('mix', 0, 1, 0.3, { step: 0.01 }),
      param('sync', 0, 1, 0, { step: 1, choices: ['free', 'sync'], toggle: true }),
      param('pingpong', 0, 1, 0, { step: 1, choices: ['off', 'on'], toggle: true }),
    ],
  },
  init: (sr) => ({ buf: new Float32Array(Math.round((sr * 23000) / 44100)), w: 0, t: 0, ring: new Float64Array(DELAY_CLK_PPQN), seen: 0, prev: false, beat: Math.round(sr / 2) }),
  process(c, s) {
    const len = s.buf.length;
    const half = Math.floor(len / 2);
    const pp = (c.p.pingpong ?? 0) >= 0.5;
    if (c.connected.clk) {
      for (let i = 0; i < c.n; i++) {
        s.t++;
        const hi = c.inp.clk[i] >= 0.5;
        if (hi && !s.prev) {
          const k = s.seen % DELAY_CLK_PPQN;
          if (s.seen >= DELAY_CLK_PPQN) {
            const m = s.t - s.ring[k];
            if (m >= c.sr * 0.2 && m <= c.sr * 1.5) s.beat = s.seen === DELAY_CLK_PPQN ? m : s.beat + Math.trunc((m - s.beat) / 4);
          }
          s.ring[k] = s.t;
          s.seen++;
        }
        s.prev = hi;
      }
    }
    let samples: number;
    if ((c.p.sync ?? 0) >= 0.5) {
      const div = DELAY_DIVS[delayDivIndex(c.p.time ?? 250, 1, 1000)];
      samples = Math.round((div.num * s.beat) / div.den);
    } else samples = Math.round(((c.p.time ?? 250) / 1000) * c.sr);
    const fb = c.p.fb ?? 0;
    const mix = c.p.mix ?? 0;
    const o = c.out.out;
    const r = c.out.r;
    if (!pp) {
      const d = Math.max(1, Math.min(len - 1, samples));
      for (let i = 0; i < c.n; i++) {
        const e = s.buf[(s.w - d + len) % len];
        s.buf[s.w] = c.inp.in[i] + e * fb;
        s.w = (s.w + 1) % len;
        o[i] = c.inp.in[i] * (1 - mix) + e * mix;
        r[i] = o[i];
      }
      return;
    }
    const d = Math.max(1, Math.min(half - 1, samples));
    if (s.w >= half) s.w = 0;
    for (let i = 0; i < c.n; i++) {
      const rp = (s.w - d + half) % half;
      const ea = s.buf[rp];
      const eb = s.buf[half + rp];
      s.buf[half + s.w] = ea * fb;
      s.buf[s.w] = c.inp.in[i] + eb * fb;
      s.w = (s.w + 1) % half;
      const dry = c.inp.in[i] * (1 - mix);
      o[i] = dry + ea * mix;
      r[i] = dry + eb * mix;
    }
  },
};

/**
 * A small Freeverb-style reverb (mono): four lowpass-damped feedback combs in parallel into two series allpasses.
 * size sets the comb feedback (0.70 .. 0.98), damp the lowpass in the feedback, mix the wet share.
 */
const RV_COMB = [1116, 1188, 1277, 1356]; // delay lengths at 44.1 kHz
const RV_AP = [556, 441];
interface ReverbState {
  comb: Float32Array[];
  ci: number[];
  lp: number[];
  ap: Float32Array[];
  ai: number[];
}

const reverb: ModuleImpl<ReverbState> = {
  def: {
    type: 'reverb',
    label: 'Reverb',
    inputs: [audio('in')],
    outputs: [audio('out')],
    params: [param('size', 0, 1, 0.5, { step: 0.01 }), param('damp', 0, 1, 0.4, { step: 0.01 }), param('mix', 0, 1, 0.3, { step: 0.01 })],
  },
  init: (sr) => {
    const len = (n: number): number => Math.max(1, Math.round((n * sr) / 44100));
    return { comb: RV_COMB.map((n) => new Float32Array(len(n))), ci: [0, 0, 0, 0], lp: [0, 0, 0, 0], ap: RV_AP.map((n) => new Float32Array(len(n))), ai: [0, 0] };
  },
  process(c, s) {
    const fb = 0.7 + 0.28 * (c.p.size ?? 0.5);
    const d1 = (c.p.damp ?? 0.4) * 0.4;
    const mix = c.p.mix ?? 0.3;
    for (let i = 0; i < c.n; i++) {
      const x = c.inp.in[i];
      const g = x * 0.0625;
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        const buf = s.comb[k];
        const o = buf[s.ci[k]];
        s.lp[k] = o * (1 - d1) + s.lp[k] * d1;
        buf[s.ci[k]] = g + s.lp[k] * fb;
        if (++s.ci[k] === buf.length) s.ci[k] = 0;
        sum += o;
      }
      for (let k = 0; k < 2; k++) {
        const buf = s.ap[k];
        const bo = buf[s.ai[k]];
        const y = bo - sum;
        buf[s.ai[k]] = sum + bo * 0.5;
        if (++s.ai[k] === buf.length) s.ai[k] = 0;
        sum = y;
      }
      c.out.out[i] = x * (1 - mix) + sum * mix;
    }
  },
};

const output: ModuleImpl<null> = {
  def: {
    type: 'output',
    label: 'Output',
    inputs: [{ ...audio('l'), label: 'l (mono)' }, audio('r')],
    outputs: [],
    params: [param('level', 0, 1, 0.7, { step: 0.01 })],
  },
  init: () => null,
  process() {
    /* read by the engine */
  },
};

const ALL = [fm1, osc, oscPhase, oscShapeA, oscShapeB, oscDual, lfo, g2LfoA, g2LfoB, g2LfoC, noise, metallicNoise, constant, scale, adsr, g2Adsr, vca, filter, g2Filter, g2Hpf, g2Mmf, mixer, delay, reverb, output, chip, transpose, overdrive, oscB, oscD, envMulti, g2EnvMulti, g2Cmb, g2CmbFilter, g2Classic, levAmp, levAdd, levConv, gateModule, logicInv, pulse, clockDivider, switchModule, sampleHold, quantizer, glide, keyQuantizer, partialQuantizer, random, randomClocked, logicDelay, counter8, binaryCounter, seqEvent, zeroCrossing, pitchTracker, levelMultiplier, modulator, envelopeFollower, shaper, chorus];

/**
 * Parameterized modules have two parameter inputs, p1 and p2, each with an attenuverter (-1..1), and a matrix that
 * says which parameters p1, p2 and the knobs k1..k4 control. A parameter's
 * effective value is its base + (block mean of p1 x att1 + block mean of p2 x att2, for the inputs that control it) x
 * (max - min), clamped.
 */
export const PIN_EXEMPT = new Set(['fm1', 'output']);
export const PIN_NAMES = ['p1', 'p2'] as const;
for (const m of ALL)
  if (!PIN_EXEMPT.has(m.def.type) && m.def.params.length) {
    m.def.paramInputs = true;
    m.def.inputs.push({ name: 'p1', kind: 'control', pin: 1 }, { name: 'p2', kind: 'control', pin: 2 });
  }

export const IMPLS: Record<string, ModuleImpl> = Object.fromEntries(ALL.map((m) => [m.def.type, m as ModuleImpl]));

export const DEFS: Record<string, ModuleDef> = Object.fromEntries(Object.values(IMPLS).map((m) => [m.def.type, m.def]));
