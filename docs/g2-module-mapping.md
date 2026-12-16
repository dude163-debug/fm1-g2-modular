# G2 module mapping

The PCH2 converter translates the first set of G2 voice modules into the
closest Modular-1 blocks. This is an intentional DSP approximation, not a
claim of binary G2 compatibility.

| G2 module | Modular-1 block | Current treatment |
| --- | --- | --- |
| Osc C (`OscC`) | Oscillator | Coarse/fine pitch, level, saw mode, and pitch modulation are retained. Other waveforms need explicit waveform-table mapping. |
| Osc Phase Mod (`OscPM`) | Osc Phase Mod | Dedicated phase-modulated oscillator with waveform, pitch, phase-depth, pulse-width, and level controls. The FM-1 implementation uses the incoming signal as a phase offset. |
| Osc Shape A (`OscShpA`) | Osc Shape A | Continuous Shape control is approximated by waveshaping the selected oscillator waveform; pitch, PM, and level are retained. |
| Osc Shape B (`OscShpB`) | Osc Shape B | Eight-wave approximation: Sine1–4, TriSaw, DoubleSaw, Pulse, and SymPulse. Shape spans 50–99%; DoubleSaw phase offset and pulse-width behavior are retained approximately. |
| Osc Dual (`OscDual`) | Osc Dual | Pulse, saw, and suboctave-square layers with independent levels, pulse width, saw phase, and Soft suboctave control. Sync/tuning modes remain approximations. |
| Metallic Noise (`MetallicNoise`) | Metallic Noise | FM-1 coloured-noise approximation with level and colour controls. |
| Filter Lowpass (`FilterLowpass`) | G2 Filter | FM-1 four-pole low-pass approximation with selectable slope and cutoff tracking. |
| Filter Highpass (`FilterHighpass`) | G2 HPF | FM-1 high-pass approximation with selectable slope and cutoff tracking. |
| Filter Multi (`FilterMulti`) | G2 MMF | FM-1 state-variable multi-mode approximation with simultaneous HP/BP/LP outputs. |
| Filter Classic (`FilterClassic`) | G2 Classic | FM-1-safe two-pole ladder-style low-pass with bounded resonance and selectable 12/18/24 dB slope. |
| Filter Comb (`FilterComb`) | G2 CMB | FM-1 frequency-spaced comb approximation with bipolar feedback, modulation, tracking, and notch/peak/deep modes. |
| Legacy delay comb | CMB2 | Retained as a useful delay-style comb effect; not the G2 frequency-spaced comb model. |
| Scope | Scope | Transparent browser diagnostic tap; the live waveform monitor is not sent to the FM-1. |
| Osc B (`OscB`) | Osc B | Shapeable G2-style oscillator: sine, triangle, saw, pulse, and DualSaw. Shape controls asymmetric pulse width and DualSaw phase offset. |
| Osc D (`OscD`) | Osc D | Compact fixed-wave oscillator: sine, triangle, saw, square, 25% pulse, and 10% pulse. Waveforms are discrete rather than morphing. |
| Noise (`Noise`) | Noise | The noise source and level are mapped. G2 colour shaping is currently approximated as white noise. |
| Envelope Multi (`EnvMulti`) | Envelope Multi | Four level/time stages are mapped to a gate-driven multi-stage envelope. G2 input, AM, sustain-mode, and curve variants remain approximations. |
| G2 LFO A/B/C | G2 LFO A/B/C | Separate G2-labelled FM-1-safe variants. A and C expose the six-wave selector (including random steps/random), B exposes the four periodic waves; all currently share the proven six-parameter LFO core while phase/sync outputs are refined. |
| LFO C (`LfoC`) | LFO | Rate and depth are retained. The current Modular-1 LFO uses its own waveform/range model. |
| Envelope ADSR (`EnvADSR`) | ADSR | Attack, decay, sustain, release, and gate are retained. G2 shape/output-mode variants are approximated. |
| G2 ADSR (`EnvADSR`) | G2 ADSR | Separate G2-labelled ADSR variant using the bounded FM-1 envelope core. |
| G2 Envelope Multi (`EnvMulti`) | G2 Envelope Multi | Separate G2-labelled multi-stage envelope variant using bounded FM-1 state. |
| Mixer 4-1A (`Mix4-1A`) | Mixer 4 | Four connected inputs are summed with equal initial levels. |
| Filter Nord (`FltNord`) | Filter | Frequency, resonance, keyboard tracking, and envelope CV amount are retained. The current filter exposes its own LP12/LP24/BP/HP outputs. |
| Overdrive | Overdrive | Amount is translated to a controllable soft-clipping stage. G2 type and shape variants remain approximations. |
| Level Amp (`LevAmp`) | Lev Amp | FM-1 stateless gain/attenuation utility, limited to ×0.25..×4. |
| Level Add (`LevAdd`) | Lev Add | Adds a modulated offset with a bounded amount control. |
| Level Converter (`LevConv`) | Lev Conv | Converts bipolar/positive/negative signal polarity, including inverted forms. |
| Level Multiplier | Level Multiplier | Multiplies an audio signal by a bounded control level and gain. |
| Modulator | Modulator | Four-quadrant carrier/modulator multiplication with depth and offset. |
| Envelope Follower | Envelope Follower | Rectified audio amplitude follower with attack/release smoothing. |
| Gate | Gate | Strict thresholded control-rate gate output. |
| Logic Inverter | Logic Inverter | Strict digital inversion, separate from analog polarity conversion. |
| Pulse | Pulse | Rising-edge triggered pulse with bounded millisecond duration. |
| Clock Divider | Clock Divider | Counts rising clock edges and emits a pulse at the selected division. |
| Switch (`Sw2-1`) | Switch | Two-input signal switch selected by a control input. |
| Sample/Track Hold (`S&H`, `T&H`) | Sample/Track Hold | One-sample state utility with bounded hold state. |
| Quantizer | Quantizer | Snaps a control signal to configurable divisions per octave. |
| Glide | Glide | Bounded one-pole slew for pitch and control signals. |
| Note Quantizer (`NoteQuant`) | Quantizer | Basic semitone quantizer retained for FM-1 compatibility. |
| Key Quantizer (`KeyQuant`) | Key Quantizer | Scale-aware quantizer with selectable octave note mask. |
| Partial Quantizer (`PartQuant`) | Partial Quantizer | Harmonic/undertone quantizer with a bounded partial range. |
| Random generator | Random | Smooth bipolar random control with rate and depth limits. |
| Clocked random generator | Clocked Random | Rising-edge sampled bipolar random control with depth and offset. |
| Seq Event (`SeqEvent`) | Seq Event | Compact 16-step clocked event sequencer with value, gate, and end-of-cycle outputs. |
| 8 Counter / Binary Counter | 8 Counter / Binary Counter | Eight bounded binary clock divisions for timing and sequencer support. |
| Logic Delay (`Delay`) | Logic Delay | Bounded positive-edge, negative-edge, or cycle delay for logic signals. |
| Zero Crossing | Zero Crossing | Positive threshold crossing converted to a one-sample control pulse. |
| Pitch Tracker | Pitch Tracker | Bounded zero-crossing period estimate converted to pitch CV relative to C4. |
| 2 outputs (`2-Out`) | Output | The generated VCA feeds left and right output. |

The G2 module reference in the supplied manual is the source for future
parameter and signal-behaviour refinements. Unsupported G2 modules are
rejected by the converter rather than silently dropped.

The editor's FM-1 diagnostics report marks these mapped modules as G2
approximations before Send/Store. It also blocks flashing when a patch exceeds
the current module, cable, delay/comb, or reverb limits.
