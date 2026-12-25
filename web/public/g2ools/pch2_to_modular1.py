"""Convert a supported Nord Modular G2 voice patch to Modular-1 JSON."""
import argparse
import json
from pathlib import Path

from nord.g2.file import Pch2File

MODULE_MAP = {"EnvADSR": "adsr", "LfoC": "lfo", "OscC": "osc",
              "OscPM": "osc-phase", "OscPhaseMod": "osc-phase",
              "OscShapeA": "osc-shape-a", "OscShpA": "osc-shape-a",
              "OscShapeB": "osc-shape-b", "OscShpB": "osc-shape-b",
              "OscDual": "osc-dual", "Dual": "osc-dual",
              "Mix4-1A": "mixer", "FltNord": "filter", "2-Out": "output",
              "Overdrive": "overdrive", "OscB": "osc-b", "OscD": "osc-d",
              "Noise": "noise", "EnvMulti": "env-multi"}
MODULE_MAP.update({"MetallicNoise": "metal-noise", "FilterLowpass": "g2-filter", "FilterHighpass": "g2-hpf", "FilterMulti": "g2-mmf", "FilterClassic": "g2-classic", "FilterComb": "g2-cmb-filter", "LevAmp": "lev-amp", "LevAdd": "lev-add", "LevConv": "lev-conv", "Gate": "gate", "LogicInv": "logic-inv", "Pulse": "pulse", "ClockDiv": "clock-divider", "Sw2-1": "switch", "S&H": "sample-hold", "T&H": "sample-hold", "Quantizer": "quantizer", "Glide": "glide", "NoteQuant": "quantizer", "KeyQuant": "key-quantizer", "PartQuant": "partial-quantizer", "SeqEvent": "seq-event"})
MODULE_MAP.update({"LfoA": "lfo", "EnvADR": "adsr", "Mix2-1A": "mixer", "X-Fade": "mixer", "ModAmt": "modulator", "Constant": "const", "SwOnOffT": "switch", "LevMult": "level-multiplier", "FltMulti": "g2-mmf", "Delay": "delay"})
MODULE_MAP.update({"ModADSR": "adsr", "EnvD": "adsr", "EnvADDSR": "adsr",
                   "Mix1-1A": "mixer", "Mix1-1S": "mixer", "Mix2-1B": "mixer", "Mix4-1B": "mixer",
                   "Mix4-1C": "mixer", "Mix4-1S": "mixer", "Mix8-1A": "mixer", "MixFader": "mixer",
                   "LfoB": "lfo", "LfoShpA": "lfo", "OscA": "osc", "OscString": "osc", "OscNoise": "noise",
                   "MetNoise": "metal-noise", "FltLP": "filter"})
# The G2 Keyboard is not a module in Modular-1: the FM-1 panel (module 1) is its pitch, gate and velocity.
KEYBOARD = "Keyboard"
KEYBOARD_PORTS = {"Gate": "gate", "Lin": "pitch", "Exp": "pitch", "Pitch": "pitch", "Vel": "vel", "Velocity": "vel"}
SUPPORTED = set(MODULE_MAP) | {KEYBOARD}
VALID_IN = {
    "osc": {"pitch", "pm", "p1", "p2"}, "osc-phase": {"pitch", "pm", "p1", "p2"}, "osc-shape-a": {"pitch", "pm", "p1", "p2"},
    "osc-shape-b": {"pitch", "pm", "p1", "p2"}, "osc-b": {"pitch", "pm", "p1", "p2"}, "osc-d": {"pitch", "pm", "p1", "p2"},
    "osc-dual": {"pitch", "pw", "phase", "p1", "p2"}, "noise": {"p1", "p2"}, "metal-noise": {"p1", "p2"},
    "adsr": {"gate", "p1", "p2"}, "env-multi": {"gate", "p1", "p2"}, "switch": {"a", "b", "sel"},
    "filter": {"in", "cv", "morph", "p1", "p2"}, "g2-mmf": {"in", "cv", "res", "p1", "p2"},
    "g2-filter": {"in", "cv", "p1", "p2"}, "g2-hpf": {"in", "cv", "p1", "p2"}, "mixer": {"in1", "in2", "in3", "in4", "p1", "p2"},
    "vca": {"in", "cv", "p1", "p2"}, "lfo": {"clk", "reset", "p1", "p2"}, "output": {"l", "r"},
    "lev-amp": {"in", "p1", "p2"}, "lev-add": {"in", "offset", "p1", "p2"}, "lev-conv": {"in", "p1", "p2"},
    "const": {"p1", "p2"}, "modulator": {"carrier", "mod", "p1", "p2"}, "delay": {"in", "clk", "p1", "p2"},
    "overdrive": {"in", "p1", "p2"}, "gate": {"in", "p1", "p2"}, "clock-divider": {"clk", "p1", "p2"},
    "sample-hold": {"in", "trig", "p1", "p2"}, "quantizer": {"in", "p1", "p2"}, "glide": {"in", "p1", "p2"},
    "key-quantizer": {"in", "p1", "p2"}, "partial-quantizer": {"in", "p1", "p2"}, "logic-inv": {"in"},
    "level-multiplier": {"in", "amount", "p1", "p2"}, "pulse": {"trig", "p1", "p2"},
}
MIXER_TYPES = ("Mix1-1A", "Mix1-1S", "Mix2-1B", "Mix4-1B", "Mix4-1C", "Mix4-1S", "Mix8-1A", "MixFader")
oscillator_types = {"OscC", "OscB", "OscD", "OscPM", "OscPhaseMod", "OscShapeA", "OscShpA",
                    "OscShapeB", "OscShpB", "OscDual", "Dual", "OscA", "OscString"}


def _params(module):
    return {p.type.name: p.variations[0] for p in module.params}


def _clamp(value, lo, hi):
    return max(lo, min(hi, value))


def _position(module, column, row):
    return int(getattr(module, "horiz", column * 220) * 55), int(getattr(module, "vert", row * 260) * 90)


def convert(path: Path) -> dict:
    patch = Pch2File(str(path)).patch
    fx_warning = bool(patch.fx.modules)
    source = {m.index: m for m in patch.voice.modules}
    unknown = {m.type.shortnm for m in source.values()} - SUPPORTED
    active = {i: m for i, m in source.items() if m.type.shortnm in SUPPORTED and m.type.shortnm != KEYBOARD}
    remap = {old: n + 2 for n, old in enumerate(sorted(active))}
    graph = {"version": 2, "name": path.stem, "modules": [], "cables": []}
    warnings = []
    if fx_warning:
        warnings.append("FX-area modules ignored: only the G2 voice area is converted")
    if unknown:
        warnings.append("unsupported G2 modules omitted: " + ", ".join(sorted(unknown)))

    def kind_of(old_id):
        return MODULE_MAP.get(source[old_id].type.shortnm, "")

    def wire(src, out, dst, port):
        if src in remap and dst in remap:
            graph["cables"].append({"from": {"module": remap[src], "port": out},
                                    "to": {"module": remap[dst], "port": port}})

    def panel_wire(out, dst, port):
        if dst in remap:
            graph["cables"].append({"from": {"module": 1, "port": out},
                                    "to": {"module": remap[dst], "port": port}})

    def wire_to_synthetic(src, out, dst, port):
        if src in remap:
            graph["cables"].append({"from": {"module": remap[src], "port": out},
                                    "to": {"module": dst, "port": port}})

    graph["modules"].append({"id": 1, "type": "fm1", "x": 0, "y": 0, "params": {}})
    for ordinal, (old_id, module) in enumerate(sorted(active.items())):
        kind = MODULE_MAP[module.type.shortnm]
        p = _params(module)
        x, y = _position(module, ordinal % 5, ordinal // 5)
        if kind == "osc-dual":
            add = {"coarse": p.get("FreqCoarse", 64) - 64, "fine": (p.get("FreqFine", 64) - 64) * 0.8,
                   "sqrLevel": _clamp(p.get("SqrLevel", 127) / 127, 0, 1),
                   "sawLevel": _clamp(p.get("SawLevel", 0) / 127, 0, 1),
                   "subLevel": _clamp(p.get("SubOctLevel", 0) / 127, 0, 1),
                   "pw": _clamp(p.get("SqrPW", 64) / 127, .01, .99),
                   "sawPhase": (p.get("SawPhase", 64) - 64) / 127,
                   "soft": int(bool(p.get("Soft", 0)))}
        elif kind in ("osc", "osc-phase", "osc-shape-a", "osc-shape-b", "osc-b", "osc-d"):
            if module.type.shortnm == "OscB":
                g2_wave = p.get("Waveform", 0)
                # Osc B: sine, triangle, saw, shapeable pulse, DualSaw.
                wave = {0: 0, 1: 1, 2: 2, 3: 3, 4: 4}.get(g2_wave, 0)
                pulse_width = _clamp(p.get("Shape", 64) / 127, .05, .95)
            elif kind == "osc-d":
                g2_wave = getattr(module.modes[0], "value", 0)
                # G2 Osc D: six fixed waveforms selected in the editor.
                wave = {0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5}.get(g2_wave, 0)
                pulse_width = {4: 0.25, 5: 0.10}.get(g2_wave, 0.5)
            elif kind in ("osc-phase", "osc-shape-a", "osc-shape-b"):
                # OscPM uses a fixed waveform selector in most G2 patches;
                # retain it when present and map the dedicated PhaseMod
                # amount to Modular-1's phase modulation depth.
                g2_wave = getattr(module.modes[0], "value", 0) if getattr(module, "modes", None) else 0
                wave = _clamp(g2_wave, 0, 3)
                pulse_width = _clamp(p.get("PW", p.get("Shape", 64)) / 127, .05, .95)
            else:
                g2_wave = p.get("Waveform", getattr(module.modes[0], "value", 0) if getattr(module, "modes", None) else 0)
                wave = _clamp(g2_wave, 0, 3)
                pulse_width = _clamp(p.get("PW", p.get("Shape", 64)) / 127, .05, .95)
            add = {"wave": wave, "coarse": p.get("FreqCoarse", 64) - 64,
                   "fine": (p.get("FreqFine", 64) - 64) * 0.8,
                   "pw": pulse_width,
                   "shape": pulse_width if kind in ("osc-shape-a", "osc-shape-b") else None,
                   "pm": _clamp(p.get("PhaseMod", p.get("PM", 0)) / 16, 0, 8) if kind == "osc-phase" else 0,
                   "level": _clamp(p.get("Level", 108) / 127, 0, 1)}
        elif kind == "lfo":
            g2_wave = p.get("Waveform", getattr(module.modes[0], "value", 0) if getattr(module, "modes", None) else 0)
            lfo_wave = min(g2_wave, 3)
            if g2_wave > 3:
                warnings.append(f"module {old_id}: random LFO waveform approximated")
            add = {"wave": lfo_wave, "rate": _clamp(0.64 * 2 ** ((p.get("Rate", 64) - 64) / 24), .01, 20),
                   "depth": _clamp(p.get("Amount", 127) / 127, 0, 1)}
        elif kind == "adsr":
            add = {"a": min(5, .001 * 2 ** (p.get("Attack", 0) / 13)),
                   "d": min(5, .022 * 2 ** (p.get("Decay", 0) / 11.17)),
                   "s": _clamp(p.get("Sustain", 127) / 127, 0, 1),
                   "r": min(5, .0048 * 2 ** (p.get("Release", 0) / 8.26))}
        elif kind == "env-multi":
            add = {}
            for n in range(1, 5):
                add[f"l{n}"] = _clamp(p.get(f"Level{n}", 64) / 127, 0, 1)
                add[f"t{n}"] = min(5, .0005 * 2 ** (p.get(f"Time{n}", 0) / 17.8))
        elif kind == "filter":
            if p.get("FilterType", 0) != 0:
                warnings.append(f"module {old_id}: filter mode approximated as low-pass")
            if p.get("Slope", 1) != 1:
                warnings.append(f"module {old_id}: filter slope approximated by Modular-1")
            add = {"cutoff": _clamp(220 * 2 ** ((p.get("Freq", 48) - 48) / 12), 20, 4000),
                   "res": _clamp(p.get("Res", 0) / 127, 0, 1),
                   "track": int(bool(p.get("Kbt", 0))),
                   "cvamt": _clamp(p.get("PitchMod", 0) / 24, 0, 4)}
        elif kind == "overdrive":
            add = {"amount": _clamp(p.get("Amount", 0) / 127, 0, 1)}
        elif kind == "noise":
            add = {"level": 0.7}
            if p.get("Color", 0):
                warnings.append(f"module {old_id}: G2 noise color approximated as white noise")
        elif kind == "mixer":
            n_in = 1 if module.type.shortnm == "Mix1-1A" else 4
            add = {f"l{i}": _clamp(p.get(f"Lev{i}", p.get("Lev", 127 if n_in == 1 else 32)) / 127, 0, 1)
                   for i in range(1, 5)}
            if module.type.shortnm in ("Mix8-1A", "Mix4-1B", "Mix4-1C", "Mix2-1B", "MixFader", "Mix1-1S", "Mix4-1S") and not p:
                warnings.append(f"module {old_id}: mixer levels not read, defaults used")
            for i in range(1, 5):
                if f"Lev{i}" not in p and "Lev" not in p and n_in > 1:
                    add[f"l{i}"] = 0.25
        elif kind == "modulator":
            add = {"depth": 1, "offset": 0}
        elif kind == "const":
            add = {"value": 0}
        elif kind == "delay":
            add = {"time": 0.1, "feedback": 0, "mix": 1}
        else:
            add = {"level": .65}
        graph["modules"].append({"id": remap[old_id], "type": kind, "x": x, "y": y, "params": add})
        if kind in ("osc", "osc-phase", "osc-shape-a", "osc-shape-b", "osc-b", "osc-d"):
            graph["modules"][-1]["map"] = {"p1": ["fine"]}
            graph["modules"][-1]["att"] = [p.get("PitchMod", 0) / 200, 1]

    # Modular-1's VCA is the closest equivalent to the G2 audio envelope
    # stage, so insert one on the main filter-to-output path.
    filter_ids = [i for i, m in active.items() if m.type.shortnm == "FltNord"]
    output_ids = [i for i, m in active.items() if m.type.shortnm == "2-Out"]
    env_ids = [i for i, m in active.items() if m.type.shortnm == "EnvADSR"]
    vca_id = max(remap.values(), default=1) + 1
    if filter_ids and output_ids:
        graph["modules"].append({"id": vca_id, "type": "vca", "x": 880, "y": 0,
                                  "params": {"gain": 1}})

    # G2 Keyboard is implicit in PCH2. The FM-1 panel provides pitch and gate.
    for old_id, module in source.items():
        if module.type.shortnm in oscillator_types:
            panel_wire("pitch", old_id, "pitch")
        elif module.type.shortnm in ("EnvADSR", "EnvADR", "ModADSR", "EnvD", "EnvADDSR", "EnvMulti"):
            panel_wire("gate", old_id, "gate")

    out_map = {"Out": "out", "Env": "env"}
    in_map = {"In": "in", "In1": "in1", "In2": "in2", "In3": "in3", "In4": "in4",
              "InL": "l", "InR": "r", "PitchVar": "p1", "FreqVar": "cv"}
    # A mixer's "Chain" input takes the first of its four inputs that no explicit In uses.
    MIXER_IN = {"In": 1, "In1": 1, "In2": 2, "In3": 3, "In4": 4}
    mixer_used = {}
    for net in patch.voice.netlist.nets:
        for d in net.inputs:
            if source[d.module.index].type.shortnm in MIXER_TYPES and d.type.name in MIXER_IN:
                mixer_used.setdefault(d.module.index, set()).add(MIXER_IN[d.type.name])

    def mixer_free_port(dst):
        used = mixer_used.setdefault(dst, set())
        for k in range(1, 5):
            if k not in used:
                used.add(k)
                return f"in{k}"
        return None

    for net in patch.voice.netlist.nets:
        if net.output is None:
            continue
        src = net.output.module.index
        src_port = net.output.type.name
        for dest in net.inputs:
            dst = dest.module.index
            dst_port = dest.type.name
            if source[dst].type.shortnm == "EnvMulti" and dst_port != "Gate":
                # G2 EnvMulti "In" is a signal input; Modular-1 env-multi only has "gate".
                continue
            if source[dst].type.shortnm in ("EnvADSR", "EnvADR", "ModADSR", "EnvD", "EnvADDSR") and dst_port == "In":
                # The G2 ADSR audio input is part of its envelope follower
                # behaviour. Modular-1 ADSR is gate-driven, so omit it.
                continue
            if source[src].type.shortnm == KEYBOARD:
                panel_port = KEYBOARD_PORTS.get(src_port, "pitch")
                dst_type = source[dst].type.shortnm
                if panel_port == "gate" and dst_type in ("ModADSR", "EnvD", "EnvADDSR", "EnvADSR", "EnvMulti") and dst_port in ("Gate", "Trig", "In"):
                    kb_target = "gate"
                elif panel_port == "pitch" and dst_type in oscillator_types:
                    kb_target = "pitch"
                elif panel_port == "vel":
                    kb_target = None
                else:
                    kb_target = None
                if dst in remap and kb_target is not None:
                    cable = {"from": {"module": 1, "port": panel_port}, "to": {"module": remap[dst], "port": kb_target}}
                    if cable not in graph["cables"]:
                        graph["cables"].append(cable)
                    if src_port not in KEYBOARD_PORTS:
                        warnings.append(f"module {src}: G2 Keyboard output {src_port} approximated as pitch")
                continue
            mmf_out = {"LP": "lp", "BP": "bp", "HP": "hp"}
            is_mmf = source[src].type.shortnm == "FltMulti" and src_port in mmf_out if src in source else False
            if src in remap and dst in remap and (src_port in out_map or is_mmf):
                if is_mmf:
                    source_port = mmf_out[src_port]
                else:
                    source_port = "lp24" if source[src].type.shortnm in ("FltNord", "FltLP") else out_map[src_port]
                if source[src].type.shortnm in ("EnvADSR", "EnvADR", "ModADSR", "EnvD", "EnvADDSR") and src_port in ("Env", "Out"):
                    source_port = "env"
                target_port = in_map.get(dst_port)
                if source[dst].type.shortnm in MIXER_TYPES and dst_port == "Chain":
                    target_port = mixer_free_port(dst)
                if source[dst].type.shortnm in oscillator_types and dst_port in ("In", "PitchMod", "PM"):
                    target_port = "pm"
                if kind_of(dst) == "noise" and dst_port in ("Pitch", "PitchVar", "Lin", "Exp"):
                    target_port = None
                if source[dst].type.shortnm in ("ModADSR", "EnvD", "EnvADDSR", "EnvADSR") and dst_port in ("Gate", "Trig"):
                    target_port = "gate"
                if source[dst].type.shortnm in ("Sw2-1",) and dst_port in ("In",):
                    target_port = "a"
                if source[dst].type.shortnm in ("Mix1-1A", "Mix1-1S") and dst_port in ("In", "In1"):
                    target_port = "in1"
                if source[dst].type.shortnm in ("Mix2-1B", "Mix4-1B", "Mix4-1C", "Mix4-1S", "Mix8-1A", "MixFader", "Mix1-1S") and dst_port in ("In", "In1", "In2", "In3", "In4"):
                    target_port = {"In": "in1", "In1": "in1", "In2": "in2", "In3": "in3", "In4": "in4"}[dst_port]
                    if dst_port in ("In", "In1"):
                        target_port = "in1"
                if dst_port == "PitchVar":
                    target_port = "cv" if source[dst].type.shortnm == "FltNord" else "p1"
                if source[dst].type.shortnm in oscillator_types and dst_port in ("Pitch", "PitchMod") :
                    target_port = "pitch" if dst_port == "Pitch" else "pm"
                if source[dst].type.shortnm in oscillator_types and dst_port in ("FmMod", "FM", "ShapeMod", "Shape"):
                    target_port = "pm" if dst_port in ("FmMod", "FM") else "p1"
                if source[dst].type.shortnm in ("FltNord", "FltLP") and dst_port == "Pitch":
                    target_port = "cv"
                if source[dst].type.shortnm in ("LfoA", "LfoB", "LfoC", "LfoShpA") and dst_port in ("Rate", "RateVar"):
                    target_port = "p1"
                if source[dst].type.shortnm == "X-Fade" and dst_port == "Mod":
                    target_port = None
                if source[dst].type.shortnm == "LevMult" and dst_port == "Mod":
                    target_port = "amount"
                if source[dst].type.shortnm == "ModAmt":
                    target_port = {"In": "carrier", "Mod": "mod"}.get(dst_port)
                if source[dst].type.shortnm in ("LfoA", "LfoB", "LfoC") and dst_port == "RateVar":
                    target_port = "p1"
                # InL/InR (and the abbreviated L/R names used by some G2
                # modules) are modulation inputs, not stereo ports, except
                # on the 2-Out module. Map them to the FM-1 parameter pins.
                if source[dst].type.shortnm != "2-Out" and dst_port in ("InL", "L"):
                    target_port = "p1"
                elif source[dst].type.shortnm != "2-Out" and dst_port in ("InR", "R"):
                    target_port = "p2"
                if target_port is None and src in remap and dst in remap:
                    warnings.append(f"G2 {source[src].type.shortnm}.{src_port} -> {source[dst].type.shortnm}.{dst_port} not converted")
                if target_port is not None and kind_of(dst) in VALID_IN and target_port not in VALID_IN[kind_of(dst)]:
                    warnings.append(f"module {dst}: no Modular-1 port for G2 {dst_port}, cable omitted")
                    target_port = None
                if target_port is not None:
                    # The G2 patch's envelope-to-output net is represented by
                    # the synthetic VCA below, rather than a direct output.
                    if source[dst].type.shortnm == "2-Out" and source[src].type.shortnm == "EnvADSR":
                        continue
                    wire(src, source_port, dst, target_port)

    if filter_ids and output_ids:
        overdrive_ids = [i for i, m in active.items() if m.type.shortnm == "Overdrive"]
        if overdrive_ids:
            wire_to_synthetic(overdrive_ids[0], "out", vca_id, "in")
        else:
            wire_to_synthetic(filter_ids[0], "lp24", vca_id, "in")
        if len(env_ids) > 1:
            wire_to_synthetic(env_ids[1], "env", vca_id, "cv")
        for port in ("l", "r"):
            graph["cables"].append({"from": {"module": vca_id, "port": "out"},
                                    "to": {"module": remap[output_ids[0]], "port": port}})

    # Some G2 voice patches have no 2-Out module, or route the final signal
    # through an unsupported FX module. Always provide a usable output stage
    # for the converted voice area and connect the last supported audio block.
    if not output_ids:
        output_id = max((m["id"] for m in graph["modules"]), default=1) + 1
        graph["modules"].append({"id": output_id, "type": "output", "x": 1100, "y": 0, "params": {"level": .65}})
        output_ids = [output_id]
    out_id = remap.get(output_ids[0], output_ids[0])
    connected_ports = {c["to"]["port"] for c in graph["cables"] if c["to"]["module"] == out_id}
    if not {"l", "r"}.issubset(connected_ports):
        priority = ("vca", "overdrive", "g2-filter", "filter", "g2-hpf", "g2-mmf", "mixer", "osc-b", "osc-d", "osc", "noise")
        candidate = next((m for typ in priority for m in reversed(graph["modules"]) if m["type"] == typ), None)
        if candidate:
            if candidate["type"] == "g2-mmf":
                src_port = "lp"
            elif candidate["type"] == "filter":
                src_port = "lp24"
            else:
                src_port = "out"
            for port in ("l", "r"):
                if port not in connected_ports:
                    graph["cables"].append({"from": {"module": candidate["id"], "port": src_port}, "to": {"module": out_id, "port": port}})
            warnings.append(f"output fallback connected from {candidate['type']}")
        else:
            warnings.append("no supported audio source could be connected to the output")

    if warnings:
        graph["warnings"] = sorted(set(warnings))
    return graph


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("patch", type=Path)
    parser.add_argument("-o", "--output", type=Path)
    args = parser.parse_args()
    # Installed G2 patches often live under Program Files, which is not
    # writable for ordinary users. Put the generated file in the current
    # working directory unless an explicit output path is supplied.
    output = args.output or (Path.cwd() / (args.patch.stem + ".modular1.json"))
    output.write_text(json.dumps(convert(args.patch), indent=2), encoding="utf-8")
    print(output)


if __name__ == "__main__":
    main()
