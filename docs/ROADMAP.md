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
- [x] Browser oscilloscope monitor and transparent Scope tap.
- [x] G2 Noise mapping.
- [x] Envelope Multi mapping.
- [x] Nord-style filter mapping.
- [x] Overdrive module and converter path.
- [x] Preset bank and FM-1 knob matrix support inherited from Modular-1.
- [x] Module selection and LCD parameter paging inherited from Modular-1.

## Phase 1 - Core G2 voice modules

- [ ] Additional G2 noise/metallic oscillator variants.
- [ ] G2 filter variants: Classic, Highpass, Multi-mode, Comb.
- [ ] Additional envelope modes and curve behavior.
- [ ] LFO A/B/C differences and sync behavior.

Acceptance: each module appears in the editor dropdown, survives a converted
patch, renders in the browser, builds in firmware CI, and has a documented
approximation level.

## Phase 2 - Utilities and modulation

- [ ] Level add, converter, amplifier, multiplier, modulator, and envelope
  follower.
- [ ] Switches, multiplexers, sample/track-and-hold.
- [ ] Quantizers, scalers, glide, pitch tracker, and zero-crossing utilities.
- [ ] Random generators and clocked random modules.

## Phase 3 - Effects and routing

- [ ] Chorus, phaser, flanger, frequency shifter, pitch shifter.
- [ ] Compressor, digitizer, additional delay modes, and improved reverb.
- [ ] Mixer/pan/crossfader variants.

## Phase 4 - Sequencing and MIDI

- [ ] Practical G2 sequencer modules that fit the FM-1 memory budget.
- [ ] Note and control sequencers.
- [ ] MIDI receive/send modules where the FM-1 transport supports them.

## Phase 5 - Performance workflow

- [x] Preset bank upload and recall.
- [x] FM-1 knob matrix routing, including filter cutoff and resonance/Q.
- [x] Module selection and parameter pages on the FM-1 display.
- [ ] Named user presets and patch metadata on-device.
- [ ] G2-style variations/morph snapshots.
- [ ] Controlled mutate/randomize operation with parameter locks.
- [ ] Performance templates for common knob assignments.

## Release gates

Before flashing hardware:

1. `web` tests and build are green.
2. `pages` deployment is green and the published editor loads the new module.
3. Browser and firmware golden/render tests pass where available.
4. The converted patch is tested in the editor and stored in a reversible FM-1
   preset slot.
5. The existing FM-1 firmware and patch state have a verified backup.

## Current next step

Validate **Osc Shape B**, then begin the G2 filter variants.
