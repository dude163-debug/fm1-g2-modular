# G2 module mapping

The PCH2 converter translates the first set of G2 voice modules into the
closest Modular-1 blocks. This is an intentional DSP approximation, not a
claim of binary G2 compatibility.

| G2 module | Modular-1 block | Current treatment |
| --- | --- | --- |
| Osc C (`OscC`) | Oscillator | Coarse/fine pitch, level, saw mode, and pitch modulation are retained. Other waveforms need explicit waveform-table mapping. |
| Osc B (`OscB`) | Osc B | Distinct editor/firmware identity using the shared oscillator DSP. Coarse/fine pitch, waveform, and shape/pulse width are mapped. Dual-saw is approximated as saw. |
| Osc D (`OscD`) | Osc D | Distinct editor/firmware identity using the shared oscillator DSP. Coarse/fine pitch and waveform are mapped. |
| Noise (`Noise`) | Noise | The noise source and level are mapped. G2 colour shaping is currently approximated as white noise. |
| Envelope Multi (`EnvMulti`) | Envelope Multi | Four level/time stages are mapped to a gate-driven multi-stage envelope. G2 input, AM, sustain-mode, and curve variants remain approximations. |
| LFO C (`LfoC`) | LFO | Rate and depth are retained. The current Modular-1 LFO uses its own waveform/range model. |
| Envelope ADSR (`EnvADSR`) | ADSR | Attack, decay, sustain, release, and gate are retained. G2 shape/output-mode variants are approximated. |
| Mixer 4-1A (`Mix4-1A`) | Mixer 4 | Four connected inputs are summed with equal initial levels. |
| Filter Nord (`FltNord`) | Filter | Frequency, resonance, keyboard tracking, and envelope CV amount are retained. The current filter exposes its own LP12/LP24/BP/HP outputs. |
| Overdrive | Overdrive | Amount is translated to a controllable soft-clipping stage. G2 type and shape variants remain approximations. |
| 2 outputs (`2-Out`) | Output | The generated VCA feeds left and right output. |

The G2 module reference in the supplied manual is the source for future
parameter and signal-behaviour refinements. Unsupported G2 modules are
rejected by the converter rather than silently dropped.
