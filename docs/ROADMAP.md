# FM-1 G2 Interpretation Roadmap

## Goal

Build a practical, modern interpretation of the Nord Modular G2 for the
M-VAVE FM-1. The project targets familiar G2 signal flow and patching while
respecting the FM-1's CPU, memory, display, audio, and control limits. It is
not intended to be binary-compatible with the original G2.

## Working rules

Every module addition should update all four layers:

1. Browser module definition and reference DSP.
2. FM-1 firmware definition and fixed-point DSP.
3. `.pch2` converter mapping, including an explicit approximation warning when
   the G2 behavior cannot be represented exactly.
4. Documentation and a test patch or automated test.

Type and parameter indices remain append-only so existing Modular-1 patches
continue to load. New firmware is tested in GitHub Actions before any FM-1
flash is attempted.

## Completed

- [x] G2 `.pch2` to Modular-1 graph conversion path.
- [x] Osc C/base oscillator mapping.
- [x] Osc B with shapeable pulse and DualSaw behavior.
- [x] Osc D with fixed G2-style waveform choices.
- [x] Osc Phase Mod with dedicated phase-modulation input and depth.
- [x] Shape Osc A with a continuous timbral Shape control.
- [x] Shape Osc B as a distinct converter/editor/firmware module.
- [x] Dual Oscillator with pulse, saw, and suboctave layers.
- [x] Metallic Noise approximation.
- [x] Browser oscilloscope monitor.
- [x] G2 Noise mapping.
- [x] Envelope Multi mapping.
- [x] Nord-style filter mapping.
- [x] G2 lowpass, highpass, and multimode filter variants with FM-1-safe
  resonance feedback.
- [x] G2 frequency comb filter, while retaining the original delay-style comb
  as `CMB2`.
- [x] FM-1 resource budget indicator for modules, cables, delay/comb buffers,
  and reverb.
- [x] Level-group foundation: Lev Amp, Lev Add, and Lev Conv.
- [x] Overdrive module and converter path.
- [x] Preset bank and FM-1 knob matrix support inherited from Modular-1.
- [x] Module selection and LCD parameter paging inherited from Modular-1.

## Phase 1 - Core G2 voice modules

- [ ] Additional G2 noise/metallic oscillator variants.
- [ ] Classic lowpass filter with FM-1-safe resonance and slope choices.
- [x] G2-labelled ADSR and Envelope Multi variants (baseline FM-1-safe behavior).
- [x] G2-labelled LFO A/B/C variants (baseline FM-1-safe behavior).

Acceptance: each module appears in the editor dropdown, survives a converted
patch, renders in the browser, builds in firmware CI, and has a documented
approximation level.

## G2Alike-informed FM-1 features

These are design patterns we can reproduce without copying G2Alike source.
They are deliberately limited to features that make sense on the FM-1 or in
the companion editor.

- [ ] Capability matrix for every module: browser DSP, firmware DSP, `.pch2`
  conversion, parameter count, and approximation notes.
- [ ] Patch diagnostics view showing unsupported modules, approximations, and
  FM-1 resource usage before a patch is flashed.
- [ ] Compact performance view with the current patch name, four assigned
  macros, active variation, and a small signal-flow summary.
- [ ] Explicit macro/performance assignments for cutoff, resonance, drive,
  envelope amount, oscillator mix, and effect depth.
- [ ] Host/editor automation model for the browser companion, kept separate
  from the FM-1 firmware protocol so it cannot increase firmware memory use.
- [ ] Four-slot patch comparison and safe copy of parameters between slots,
  implemented through the existing preset/patch format.
- [ ] Portable reference patches that demonstrate each approximation and its
  expected G2-style sound.

Out of scope for the FM-1 port: a full G2 canvas renderer on the hardware,
unlimited polyphony, arbitrary VST hosting, and binary-compatible G2 DSP. A
desktop VST/editor can be considered later as a separate companion project.

## Shared-engine review and port priorities

The Chris Purusha projects are a reference and optional desktop companion, not
a replacement for the FM-1 implementation. Existing browser and firmware
modules remain authoritative for the FM-1 and are preserved. New work is
prioritized as follows:

### Tier 1 — port first

Low-memory, deterministic modules that map naturally to the current engine:

- oscillators, Shape/Phase variants, noise, envelopes, LFOs, mixers, level
  utilities, logic, clocks, switches, and scalers;
- lowpass/highpass/multimode/classic/comb filters using bounded state;
- compact distortion, compressor, chorus, phaser, and short delay effects;
- performance controls, morph-style macro routing, and patch diagnostics.

### Tier 2 — port with explicit limits

Useful modules that need bounded buffers, reduced voices, or simplified DSP:

- longer delays and reverb;
- frequency/pitch shifters, flanger, digitizer, and resonator;
- sequencers, sample-and-hold, random generators, and MIDI utilities;
- richer multi-output routing and four-slot performance behavior.

Each Tier 2 module must declare its RAM/DSP cost and fallback behavior before
being added to firmware.

### Tier 3 — desktop/reference only unless profiling proves otherwise

Modules that are likely to exceed the FM-1's practical budget, such as large
sample playback, unrestricted polyphony, full G2 slot emulation, and arbitrary
host/plugin features. These may still inform the browser editor or a future
desktop companion without being placed in the firmware catalog.

The shared engine and editor repositories are GPL-3. If source code is ever
used directly, preserve the license and attribution; otherwise implement the
FM-1 DSP independently from documented behavior and test patches.

## Phase 2 - Utilities and modulation

- [x] Level multiplier, modulator, and envelope follower.
- [x] Switch and sample/track-and-hold utilities with bounded state.
- [x] Quantizer, glide, key quantizer, and partial quantizer utilities with bounded control-rate state.
- [x] Pitch tracker and zero-crossing utilities.
- [x] Random generators and clocked random modules.

### Logic and clock utilities

- [x] Gate: threshold/boolean gate with clean digital output.
- [x] Logic Inverter: strict gate inversion, separate from analog `Lev Conv`.
- [x] Pulse: edge-triggered pulse generator with a bounded pulse time.
- [x] Clock Divider: divide incoming clock edges by selectable ratios.
- [x] Logic Delay: clock/gate delay with a small FM-1-safe timing range.
- [x] Basic counters: 8 Counter and Binary Counter with bounded state.

These modules must use explicit thresholded gate semantics so noisy analog
signals cannot be mistaken for clocks. They are planned as compact control-rate
DSP and should not allocate audio-rate delay buffers.

## Phase 3 - Effects and routing

- [ ] Chorus, phaser, flanger, frequency shifter, pitch shifter.
- [ ] Compressor, digitizer, additional delay modes, and improved reverb.
- [ ] Mixer/pan/crossfader variants.

## Phase 4 - Sequencing and MIDI

- [x] Practical G2 sequencer modules that fit the FM-1 memory budget.
- [x] Compact 16-step Event sequencer; note/control variants remain future work.
- [ ] MIDI receive/send modules where the FM-1 transport supports them.

## Phase 5 - Performance workflow

- [x] Preset bank upload and recall.
- [x] FM-1 knob matrix routing, including filter cutoff and resonance/Q.
- [x] Module selection and parameter pages on the FM-1 display.
- [ ] Named user presets and patch metadata on-device.
- [ ] G2-style variations/morph snapshots.
- [ ] Controlled mutate/randomize operation with parameter locks.
- [ ] Performance templates for common knob assignments.
- [ ] Patch diagnostics and capability report before Send/Store on FM-1.
- [ ] Four-slot compare/copy workflow in the browser editor.

## Release gates

Before flashing hardware:

1. `web` tests and build are green.
2. `pages` deployment is green and the published editor loads the new module.
3. Browser and firmware golden/render tests pass where available.
4. The converted patch is tested in the editor and stored in a reversible FM-1
   preset slot.
5. The existing FM-1 firmware and patch state have a verified backup.

## Current next step

Finish the filter phase by implementing and validating **Classic**, then add
the capability matrix and pre-flash diagnostics before expanding into utility
modules.

The next planning task is to audit the existing module catalog against the
three tiers above, marking each item as **keep**, **adapt**, **defer**, or
**desktop-only**. This audit must not remove or rewrite the modules already
working in the FM-1 browser/firmware path.
