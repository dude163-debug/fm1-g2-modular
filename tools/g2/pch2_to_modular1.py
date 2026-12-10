"""Convert the supported first-variation G2 bass graph to a Modular-1 patch.

Install g2ools first, then run:
    python tools/g2/pch2_to_modular1.py path/to/patch.pch2
"""
import argparse
import json
from pathlib import Path

from nord.g2.file import Pch2File


SUPPORTED = {"EnvADSR", "LfoC", "OscC", "Mix4-1A", "FltNord", "2-Out", "Overdrive"}


def convert(path: Path) -> dict:
    patch = Pch2File(str(path)).patch
    if patch.fx.modules:
        raise ValueError("FX-area modules are not supported yet")
    modules = {m.index: m for m in patch.voice.modules}
    if {m.type.shortnm for m in modules.values()} - SUPPORTED:
        raise ValueError("the patch contains an unsupported G2 module")
    params = {i: {p.type.name: p.variations[0] for p in m.params}
              for i, m in modules.items()}
    routes = {(n.output.module.index, n.output.type.name, port.module.index, port.type.name)
              for n in patch.voice.netlist.nets if n.output is not None for port in n.inputs}
    graph = {"version": 2, "name": path.stem, "modules": [], "cables": []}

    def add(i, kind, x, y, **settings):
        graph["modules"].append({"id": i, "type": kind, "x": x, "y": y, "params": settings})

    def wire(src, out, dst, port):
        graph["cables"].append({"from": {"module": src, "port": out},
                                "to": {"module": dst, "port": port}})

    add(11, "fm1", 0, 0)
    add(2, "lfo", 0, 260, wave=0, rate=0.64 * 2 ** ((params[2]["Rate"] - 64) / 24), depth=1)
    for i in (3, 4, 5):
        p = params[i]
        add(i, "osc", 220, (i - 3) * 260, wave=2,
            coarse=p["FreqCoarse"] - 64, fine=(p["FreqFine"] - 64) * 0.8, level=0.85)
        graph["modules"][-1]["map"] = {"p1": ["fine"]}
        graph["modules"][-1]["att"] = [p["PitchMod"] / 200, 1]
        wire(11, "pitch", i, "pitch")
        wire(2, "out", i, "p1")
        wire(i, "out", 6, f"in{i - 2}")
    add(6, "mixer", 440, 0, l1=1 / 3, l2=1 / 3, l3=1 / 3)
    for i, x in ((1, 440), (8, 880)):
        p = params[i]
        add(i, "adsr", x, 300, a=min(5, 0.001 * 2 ** (p["Attack"] / 13)),
            d=min(5, 0.022 * 2 ** (p["Decay"] / 11.17)), s=p["Sustain"] / 127,
            r=min(5, 0.0048 * 2 ** (p["Release"] / 8.26)))
        wire(11, "gate", i, "gate")
    f = params[7]
    if f["FilterType"] != 0 or f["Slope"] != 1:
        raise ValueError("expected the G2 24 dB low-pass filter")
    add(7, "filter", 660, 0, cutoff=min(4000, max(20, 220 * 2 ** ((f["Freq"] - 48) / 12))),
        res=f["Res"] / 127, track=int(bool(f["Kbt"])), cvamt=min(4, f["PitchMod"] / 24))
    wire(6, "out", 7, "in")
    wire(1, "env", 7, "cv")
    add(12, "vca", 880, 0, gain=1)
    wire(7, "lp24", 12, "in")
    wire(8, "env", 12, "cv")
    add(9, "output", 1100, 0, level=0.65)
    wire(12, "out", 9, "l")
    wire(12, "out", 9, "r")
    if (10, "Out", 8, "In") not in routes:
        raise ValueError("expected the G2 overdrive and amp route")
    graph.setdefault("warnings", []).append("G2 Overdrive is bypassed by Modular-1's current module set")
    return graph


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("patch", type=Path)
    parser.add_argument("-o", "--output", type=Path)
    args = parser.parse_args()
    output = args.output or args.patch.with_suffix(".modular1.json")
    output.write_text(json.dumps(convert(args.patch), indent=2), encoding="utf-8")
    print(output)


if __name__ == "__main__":
    main()
