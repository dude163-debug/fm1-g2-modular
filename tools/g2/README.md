# G2 patch conversion

`pch2_to_modular1.py` converts the first variation of the supplied `mogBass`-style G2 patch into Modular-1 JSON. It currently covers the oscillator, mixer, LFO, envelope, filter, VCA and output modules used by that patch. Modular-1's current engine has no G2 Overdrive module, so the converter records that omission in the JSON warnings field.

The parser comes from [g2ools](https://github.com/msg/g2ools). Install it in the Python environment before running the converter.
