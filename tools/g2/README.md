# G2 patch conversion

`pch2_to_modular1.py` converts a G2 voice-area patch into Modular-1 JSON. It maps `OscC`, `LfoC`, `EnvADSR`, `Mix4-1A`, `FltNord`, and `2-Out`, adds the FM-1 panel and a VCA stage, and preserves the signal graph and approximate module layout. G2 `Overdrive` is bypassed because Modular-1's current engine has no equivalent block. The omission is recorded in the JSON `warnings` field.

The converter intentionally rejects unknown module types instead of silently producing a patch with the wrong sound. FX-area modules and some G2-specific modulation destinations still need explicit mappings.

The parser comes from [g2ools](https://github.com/msg/g2ools). Install it in the Python environment before running the converter.
