/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 morgulbrut */
/* Fixed-point patch engine, see engine.h. The reference is web/src/engine.ts / modules.ts; formulas are kept
 * line by line where possible. Number formats: signals, parameters Q16.16; oscillator phase u32 (2^32 = 1 cycle);
 * filter coefficients Q24; envelope level and rates Q30. Build: -DENG_POOL=... places the big buffers (device:
 * the .pool section). Needs 64-bit multiply (hardware) and, at block rate and on waveform edges, 64/32 division. */
#include "engine.h"
#include "defs.h"
#include "dsp_tables.h"

#ifndef ENG_POOL
#define ENG_POOL
#endif

#define ENG_MAX_MODULES 32          /* per voice; experimental 32-module budget */
#define ENG_MAX_CABLES 128
#define ENG_NBUF 40u                /* signal buffers of ENG_BLOCK samples per voice (a connected output, a summed input) */
#define ENG_NDELAY 2                /* shared delay/comb buffers; bounded by FM-1 pool */
#define ENG_NREV 1                  /* reverb modules per patch */
#define RV_LEN 5934u                /* the four combs (1116 1188 1277 1356) and two allpasses (556 441), int16 Q13 */
#define DELAY_LEN 23000u            /* 521 ms (the reference has 1.05 s: four voices do not fit in the pool with it); web/src/modules.ts caps the delay the same */
#define MAX_SUM (ENG_MAX_MODULES * 4)
#define MAX_HELD 16

#define INC_C4 25480119u            /* 261.6255653 Hz at ENG_SR, u32 phase per sample */
#define DT_MAX 1932735283u          /* 0.45 of a cycle per sample (the reference limits osc to 0.45, cutoff to 0.45 sr) */
#define TURN_PER_RAD 683565276u     /* 2^32 / 2 pi */

typedef int32_t sig_t;

static inline int32_t mulq(int32_t a, int32_t b, unsigned s) { return (int32_t)(((int64_t)a * b) >> s); }
static inline int32_t mul16(int32_t a, int32_t b) { return mulq(a, b, 16); }
/* rounded to nearest: no bias, which the filter's integrators would turn into a DC offset at low cutoffs */
static inline int32_t mulr(int32_t a, int32_t b, unsigned s) { return (int32_t)(((int64_t)a * b + ((int64_t)1 << (s - 1))) >> s); }
static inline int32_t clampi(int32_t v, int32_t lo, int32_t hi) { return v < lo ? lo : v > hi ? hi : v; }

/* ------------------------------------------------------------------ number helpers */

/* base * 2^(x / 65536), saturating at 2^32 - 1. base: a phase increment, x: octaves Q16.16 */
static uint32_t exp2_scale(uint32_t base, int32_t x)
{
    int32_t n = x >> 16;
    uint32_t fr = (uint32_t)x & 0xFFFFu, i = fr >> 8, r = fr & 255u;
    uint32_t m = EXP2_T[i] + (uint32_t)(((uint64_t)(EXP2_T[i + 1u] - EXP2_T[i]) * r) >> 8);   /* Q28, 1..2 */
    uint64_t v = ((uint64_t)base * m) >> 28;
    if (n >= 0) {
        if (n >= 32 || v >= (1ull << (32 - n)))
            return 0xFFFFFFFFu;
        return (uint32_t)(v << n);
    }
    return -n >= 64 ? 0u : (uint32_t)(v >> -n);
}

/* sin(2 pi phase), phase u32 turns -> Q16 */
static int32_t sin_turn(uint32_t ph)
{
    uint32_t i = ph >> 22, fr = (ph >> 6) & 0xFFFFu;
    int32_t s0 = SIN_T[i], s1 = SIN_T[i + 1u];
    return (s0 + (int32_t)(((int64_t)(s1 - s0) * fr) >> 16)) >> 14;
}

/* 1 / (d / 2^24) in Q24 for d (Q24) in [2^24, 2^30): 32-bit divide for a first estimate, one Newton step */
static int32_t recip24(int32_t d)
{
    int32_t x = (int32_t)(0xFFFFFFFFu / ((uint32_t)d >> 8)) << 8;
    int32_t t = (int32_t)(((int64_t)d * x) >> 24);
    return (int32_t)(((int64_t)x * ((2 << 24) - t)) >> 24);
}

static inline int32_t round_q16(int32_t v) { return (v + 32768) >> 16; }   /* Math.round for the integer params */

/* poly-BLEP residual, phase t and increment dt in u32 turns -> Q16 */
static int32_t poly_blep(uint32_t t, uint32_t dt)
{
    if (dt == 0u)
        return 0;
    if (t < dt) {
        int32_t u = (int32_t)(((uint64_t)t << 16) / dt);
        return 2 * u - (int32_t)(((int64_t)u * u) >> 16) - ENG_ONE;
    }
    if (t > 0u - dt) {
        int32_t u = (int32_t)(((uint64_t)(0u - t) << 16) / dt);      /* -(t - 1) / dt */
        return (int32_t)(((int64_t)u * u) >> 16) - 2 * u + ENG_ONE;
    }
    return 0;
}

/* the waveforms of modules.ts wave(): 0 sine, 1 triangle, 2 saw, 3 square. phase and pw in u32 turns */
static int32_t wave(int32_t kind, uint32_t ph, uint32_t dt, uint32_t pw)
{
    switch (kind) {
    case 0:
        return sin_turn(ph);
    case 1: {
        int32_t s = (int32_t)ph;
        uint32_t a = s < 0 ? 0u - (uint32_t)s : (uint32_t)s;     /* |phase - round(phase)| in 2^32 */
        return (int32_t)(a >> 14) - ENG_ONE;
    }
    case 2:
        return (int32_t)(ph >> 15) - ENG_ONE - poly_blep(ph, dt);
    default: {
        int32_t v = ph < pw ? ENG_ONE : -ENG_ONE;
        v += poly_blep(ph, dt);
        v -= poly_blep(ph - pw, dt);
        return v;
    }
    }
}

/* G2 Osc B's DualSaw: two band-limited saws with a shape-controlled phase
 * offset. Shape 50% is unison; Shape 99% is approximately 90 degrees. */
static int32_t dual_saw(uint32_t ph, uint32_t dt, uint32_t shape)
{
    int32_t offset = ((int32_t)shape - 32768) << 15; /* Q16 shape -> turn fraction */
    uint32_t ph2 = ph + (uint32_t)offset;
    return (wave(2, ph, dt, 0x80000000u) + wave(2, ph2, dt, 0x80000000u)) / 2;
}


/* log2 of a Q16 value (or of any positive integer: the offset cancels in ratios), Q16 */
static int32_t log2_q16(uint32_t x)
{
    uint32_t n, m, i, r;
    if (!x)
        return -(32 << 16);
    n = 31u - (uint32_t)__builtin_clz(x);
    m = (x << (31u - n)) & 0x7FFFFFFFu;                  /* the mantissa's fraction, 31 bits */
    i = m >> 23;
    r = (m >> 7) & 0xFFFFu;
    return (int32_t)(n << 16) + (int32_t)(LOG2_T[i] + (uint32_t)(((uint64_t)(LOG2_T[i + 1u] - LOG2_T[i]) * r) >> 16));
}

/* 2^(e / 65536) as an integer (a Q16 value), saturating */
static uint32_t exp2_q16(int32_t e)
{
    int32_t n = e >> 16;
    uint32_t fr = (uint32_t)e & 0xFFFFu, i = fr >> 8, r = fr & 255u;
    uint64_t m = EXP2_T[i] + (uint32_t)(((uint64_t)(EXP2_T[i + 1u] - EXP2_T[i]) * r) >> 8);   /* Q28 */
    if (n < 0)
        return 0;
    if (n > 31)
        return 0x7FFFFFFFu;
    m = (m << n) >> 28;
    return m > 0x7FFFFFFFu ? 0x7FFFFFFFu : (uint32_t)m;
}

static uint32_t isqrt32(uint32_t x)
{
    uint32_t r = 0, b = 1u << 30;
    while (b > x)
        b >>= 2;
    for (; b; b >>= 2) {
        if (x >= r + b) {
            x -= r + b;
            r = (r >> 1) + b;
        } else
            r >>= 1;
    }
    return r;
}

/* a parameter's position in its range as Q16 0..1: linear, or logarithmic for the cutoff (plog 2: bent, the position is
 * the square root of the octave fraction, so the low end gets more of the knob) */
static int32_t unit_of(const def_t *d, uint32_t j, int32_t v)
{
    int32_t lo = d->pmin[j], hi = d->pmax[j];
    v = clampi(v, lo, hi);
    if (d->plog && d->plog[j]) {
        int32_t l0 = log2_q16((uint32_t)lo);
        int32_t t = (int32_t)(((int64_t)(log2_q16((uint32_t)v) - l0) << 16) / (log2_q16((uint32_t)hi) - l0));
        return d->plog[j] == 2 ? (int32_t)isqrt32((uint32_t)t << 16) : t;
    }
    return (int32_t)(((int64_t)(v - lo) << 16) / (hi - lo));
}

static int32_t value_of(const def_t *d, uint32_t j, int32_t u)
{
    int32_t lo = d->pmin[j], hi = d->pmax[j];
    u = clampi(u, 0, ENG_ONE);
    if (d->plog && d->plog[j]) {
        int32_t l0 = log2_q16((uint32_t)lo), t = d->plog[j] == 2 ? (int32_t)(((int64_t)u * u) >> 16) : u;
        return clampi((int32_t)exp2_q16(l0 + (int32_t)(((int64_t)t * (log2_q16((uint32_t)hi) - l0)) >> 16)), lo, hi);
    }
    return lo + (int32_t)(((int64_t)u * (hi - lo)) >> 16);
}

/* ------------------------------------------------------------------ engine state */

typedef struct {
    uint8_t type, conn, sum0, nsum;
    uint8_t map[6];                  /* the matrix: bit j of map[s] = source s controls parameter j. s: p1 p2 k1 k2 k3 k4 */
    int32_t att[2];                  /* attenuverters of p1, p2: Q16, -1..1 */
    int32_t par[MAX_PAR], eff[MAX_PAR];
    const sig_t *in[MAX_IN];
    sig_t *out[MAX_OUT];
    union {
        struct { uint32_t phase; } osc;
        struct { uint32_t phase, seed; int32_t held; uint32_t since; int32_t interval; uint16_t ticks; uint8_t clk_hi, rst_hi; } lfo;   /* interval: clock edge distance in samples, Q8 */
        struct { uint32_t seed; } noise;
        struct { uint32_t phase, noise_clock, arp; uint16_t lfsr; uint8_t step; } chip;
        struct { uint8_t prev; uint32_t remain; int32_t out, pending; } logic_delay;
        struct { uint8_t prev; uint16_t count; } counter;
        struct { uint8_t prev; uint8_t index; int32_t value; } seq_event;
        struct { int32_t prev; } zero_crossing;
        struct { int32_t prev, pitch; uint32_t samples, period, age; } pitch_tracker;
        struct { int32_t value; } envelope_follower;
        struct { int32_t v; uint8_t stage, prev; } adsr;
        struct { int32_t v; uint8_t stage, prev; } env_multi;
        struct { int32_t ic1, ic2, jc1, jc2; } flt;   /* stage 1 and stage 2 integrators */
        struct { uint8_t prev; uint16_t count; uint32_t remain; } logic;
        struct { int32_t held; uint8_t prev; } hold;
        struct { uint32_t seed, phase; int32_t value, target; } random;
        struct { uint32_t seed; int32_t held; uint8_t prev; } random_clocked;
        struct { int32_t value; } glide;
        struct { int16_t *buf; uint32_t w, t, seen, beat; uint32_t ring[DELAY_CLK_PPQN]; uint8_t prev; } dly;
        struct { int16_t *buf; uint16_t ci[4], ai[2]; int32_t lp[4]; } rev;
    } s;
} node_t;

typedef struct {
    sig_t *dst;
    uint16_t first, n;       /* sources in sum_src[] */
} sum_t;

typedef struct {
    uint8_t loaded, nmod, nsum, nsrc, norder, nout;
    uint8_t order[ENG_MAX_MODULES], outputs[ENG_MAX_MODULES];
    uint8_t from_m[ENG_MAX_CABLES], from_p[ENG_MAX_CABLES], to_m[ENG_MAX_CABLES], to_p[ENG_MAX_CABLES];
    uint16_t ncab, nbuf, ndly, nrev;
    node_t node[ENG_MAX_MODULES];
    sum_t sum[MAX_SUM];
    const sig_t *sum_src[ENG_MAX_CABLES];
    struct { uint8_t note; int32_t vel; } held[MAX_HELD];
    uint8_t nheld;
    struct { int32_t pitch, gate, vel, root; } voice;      /* root: the scale's root note as a pitch CV (the arpeggiator's ROOT) */
    uint32_t clk_seen;
} eng_t;

/* the voices. E is the one the API calls act on (eng_voice_select; the panel code), the audio ISR walks all of them and puts the
 * pointer back. The clock is shared: ticks (24 ppqn) come from the arpeggiator or MIDI in (eng_clock_tick). */
static eng_t EV[ENG_VOICES] ENG_POOL;
static eng_t *eng_p = EV;
#define E (*eng_p)
static volatile uint32_t clk_ticks;

static sig_t buf_pool[ENG_VOICES][ENG_NBUF][ENG_BLOCK] ENG_POOL;
static int16_t dly_pool[ENG_VOICES][ENG_NDELAY][DELAY_LEN] ENG_POOL;
static int16_t rev_pool[ENG_VOICES][ENG_NREV][RV_LEN] ENG_POOL;
#define VOICE_NO ((uint32_t)(eng_p - EV))
static const sig_t zero_buf[ENG_BLOCK];
static sig_t dummy_out[ENG_BLOCK];

/* ------------------------------------------------------------------ patch loading */

static void visit(uint32_t id, uint8_t *st)
{
    uint32_t c;
    st[id] = 1;
    for (c = 0; c < E.ncab; c++) {
        if (E.to_m[c] != id)
            continue;
        if (st[E.from_m[c]] == 0)
            visit(E.from_m[c], st);
    }
    st[id] = 2;
    E.order[E.norder++] = (uint8_t)id;
}

static sig_t *buf_alloc(void)
{
    sig_t *b;
    uint32_t i;
    if (E.nbuf >= ENG_NBUF)
        return 0;
    b = buf_pool[VOICE_NO][E.nbuf++];
    for (i = 0; i < ENG_BLOCK; i++)
        b[i] = 0;
    return b;
}

static void init_state(node_t *nd)
{
    switch (nd->type) {
    case T_LFO:
        nd->s.lfo.seed = 0x2545f491u;
        nd->s.lfo.since = ENG_SR;
        break;
    case T_NOISE:
        nd->s.noise.seed = 0x1234567u;
        break;
    case T_RANDOM:
        nd->s.random.seed = 0x3c6ef35fu;
        nd->s.random.phase = ENG_ONE;
        break;
    case T_RANDOM_CLOCKED:
        nd->s.random_clocked.seed = 0x9e3779b9u;
        break;
    case T_LOGIC_DELAY:
        nd->s.logic_delay.pending = 0;
        break;
    case T_COUNTER8:
    case T_BINARY_COUNTER:
        nd->s.counter.count = 0;
        break;
    case T_SEQ_EVENT:
        nd->s.seq_event.index = 0;
        break;
    case T_ZERO_CROSSING:
        nd->s.zero_crossing.prev = 0;
        break;
    case T_PITCH_TRACKER:
        nd->s.pitch_tracker.period = ENG_SR;
        nd->s.pitch_tracker.age = ENG_SR;
        break;
    case T_ENVELOPE_FOLLOWER:
        nd->s.envelope_follower.value = 0;
        break;
    case T_CHIP:
        nd->s.chip.lfsr = 0x7fff;
        break;
    default:
        break;
    }
}

static inline int32_t rd32(const uint8_t *p)
{
    return (int32_t)((uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24);
}

/* bytes a module record has beyond its type byte and parameters: the attenuverters and the matrix */
static inline uint32_t eng_record_extra(const def_t *d) { return d->cvbase >= 0 ? 14u : 0u; }

int eng_load(const uint8_t *p, uint32_t len)
{
    uint32_t i, j, c, at = 8, ncab;
    uint8_t st[ENG_MAX_MODULES];
    E.loaded = 0;
    E.nheld = 0;
    E.voice.pitch = E.voice.gate = E.voice.vel = 0;
    E.clk_seen = clk_ticks;
    if (len < 8u || p[0] != 0xA1 || p[1] != ENG_PATCH_VERSION)
        return -1;
    E.nmod = p[2];
    ncab = (uint32_t)p[4] | (uint32_t)p[5] << 8;
    if (E.nmod > ENG_MAX_MODULES || ncab > ENG_MAX_CABLES)
        return -2;
    E.ncab = (uint16_t)ncab;
    E.nbuf = 0;
    E.ndly = 0;
    E.nrev = 0;
    for (i = 0; i < E.nmod; i++) {
        node_t *nd = &E.node[i];
        const def_t *d;
        uint8_t *z = (uint8_t *)nd;
        for (j = 0; j < sizeof *nd; j++)
            z[j] = 0;
        if (at >= len || p[at] >= N_TYPES)
            return -3;
        nd->type = p[at++];
        d = &DEFS[nd->type];
        if (at + eng_record_extra(d) + 4u * d->npar > len)
            return -3;
        for (j = 0; j < d->npar; j++, at += 4)
            nd->par[j] = rd32(p + at);
        if (d->cvbase >= 0) {
            nd->att[0] = rd32(p + at);
            nd->att[1] = rd32(p + at + 4);
            at += 8;
            for (j = 0; j < 6u; j++)
                nd->map[j] = p[at++];
        }
        init_state(nd);
        if (nd->type == T_REVERB) {
            if (E.nrev >= ENG_NREV)
                return -4;
            nd->s.rev.buf = rev_pool[VOICE_NO][E.nrev++];
            for (j = 0; j < RV_LEN; j++)
                nd->s.rev.buf[j] = 0;
        }
        if (nd->type == T_DELAY || nd->type == T_G2_CMB || nd->type == T_G2_CMB_FILTER) {
            if (E.ndly >= ENG_NDELAY)
                return -4;
            nd->s.dly.buf = dly_pool[VOICE_NO][E.ndly++];
            nd->s.dly.t = nd->s.dly.seen = nd->s.dly.prev = 0;
            nd->s.dly.beat = ENG_SR / 2u;             /* 120 bpm until a clock has come in */
            for (j = 0; j < DELAY_LEN; j++)
                nd->s.dly.buf[j] = 0;
        }
    }
    if (at + 4u * ncab > len)
        return -3;
    for (c = 0; c < ncab; c++, at += 4) {
        uint8_t fm = p[at], fp = p[at + 1], tm = p[at + 2], tp = p[at + 3];
        if (fm >= E.nmod || tm >= E.nmod || fm == tm)
            return -5;
        if (fp >= DEFS[E.node[fm].type].nout || tp >= DEFS[E.node[tm].type].nin)
            return -5;
        E.from_m[c] = fm;
        E.from_p[c] = fp;
        E.to_m[c] = tm;
        E.to_p[c] = tp;
        E.node[tm].conn |= (uint8_t)(1u << tp);
    }
    /* output buffers: one per connected output port, the dummy for the others */
    for (i = 0; i < E.nmod; i++)
        for (j = 0; j < DEFS[E.node[i].type].nout; j++)
            E.node[i].out[j] = dummy_out;
    for (c = 0; c < ncab; c++) {
        sig_t **o = &E.node[E.from_m[c]].out[E.from_p[c]];
        if (*o == dummy_out && !(*o = buf_alloc()))
            return -6;
    }
    /* inputs: none -> zeros, one cable -> the source buffer itself, several -> a summing buffer */
    E.nsum = 0;
    E.nsrc = 0;
    for (i = 0; i < E.nmod; i++) {
        node_t *nd = &E.node[i];
        nd->sum0 = E.nsum;
        for (j = 0; j < DEFS[nd->type].nin; j++) {
            uint32_t k, n = 0, first = 0;
            for (c = 0; c < ncab; c++)
                if (E.to_m[c] == i && E.to_p[c] == j)
                    n++;
            if (n == 0) {
                nd->in[j] = zero_buf;
            } else if (n == 1) {
                for (c = 0; E.to_m[c] != i || E.to_p[c] != j; c++)
                    ;
                nd->in[j] = E.node[E.from_m[c]].out[E.from_p[c]];
            } else {
                sig_t *b = buf_alloc();
                if (!b || E.nsum >= MAX_SUM)
                    return -6;
                nd->in[j] = b;
                first = E.nsrc;
                for (c = 0, k = 0; c < ncab; c++)
                    if (E.to_m[c] == i && E.to_p[c] == j)
                        E.sum_src[E.nsrc++] = E.node[E.from_m[c]].out[E.from_p[c]], k++;
                E.sum[E.nsum].dst = b;
                E.sum[E.nsum].first = (uint16_t)first;
                E.sum[E.nsum].n = (uint16_t)k;
                E.nsum++;
            }
        }
        nd->nsum = (uint8_t)(E.nsum - nd->sum0);
    }
    for (i = 0; i < E.nmod; i++)
        st[i] = 0;
    E.norder = 0;
    for (i = 0; i < E.nmod; i++)
        if (st[i] == 0)
            visit(i, st);
    E.nout = 0;
    for (i = 0; i < E.norder; i++)
        if (E.node[E.order[i]].type == T_OUTPUT)
            E.outputs[E.nout++] = E.order[i];
    E.loaded = 1;
    return 0;
}

void eng_set_att(uint32_t module, uint32_t input, int32_t q16)
{
    if (module < E.nmod && input < 2u)
        E.node[module].att[input] = q16;
}

/* what turning knob k (0..3) changes on a module: the matrix column of k1..k4, and on the modules that have no matrix
 * (fm1, output) the n-th parameter */
uint32_t eng_knob_mask(uint32_t module, uint32_t knob)
{
    const def_t *d;
    if (module >= E.nmod || knob >= 4u)
        return 0;
    d = &DEFS[E.node[module].type];
    if (d->cvbase >= 0)
        return E.node[module].map[2u + knob];
    return knob < d->npar ? 1u << knob : 0u;
}

/* Is parameter j of `module` driven by a cable from the FM-1 panel's knob k (a K1..K4 output into p1 or p2, whose matrix column
 * has j)? Then turning that knob while `module` is selected must move the panel's knob, not the base value: the two would add up
 * (and clamp), and the knob would seem to jam at the end of the range. Returns the panel's module index or -1. */
int eng_knob_panel(uint32_t module, uint32_t knob, uint32_t j)
{
    const def_t *d;
    uint32_t c;
    if (module >= E.nmod || knob >= 4u)
        return -1;
    d = &DEFS[E.node[module].type];
    if (d->cvbase < 0)
        return -1;
    for (c = 0; c < E.ncab; c++) {
        uint32_t pin;
        if (E.to_m[c] != module || E.to_p[c] < (uint32_t)d->cvbase || E.to_p[c] > (uint32_t)d->cvbase + 1u)
            continue;
        if (E.node[E.from_m[c]].type != T_FM1 || E.from_p[c] != FM1_O_K1 + knob)
            continue;
        pin = E.to_p[c] - (uint32_t)d->cvbase;
        if (E.node[module].map[pin] >> j & 1u)
            return (int)E.from_m[c];
    }
    return -1;
}

int eng_ncables(void) { return E.loaded ? E.ncab : 0; }
void eng_cable(uint32_t i, uint32_t *from, uint32_t *from_port, uint32_t *to, uint32_t *to_port)
{
    if (i >= E.ncab)
        return;
    *from = E.from_m[i];
    *from_port = E.from_p[i];
    *to = E.to_m[i];
    *to_port = E.to_p[i];
}

int eng_nmodules(void) { return E.loaded ? E.nmod : 0; }
int eng_type(uint32_t module) { return module < E.nmod ? E.node[module].type : -1; }
uint32_t eng_map(uint32_t module, uint32_t source)
{
    return module < E.nmod && source < 6u && DEFS[E.node[module].type].cvbase >= 0 ? E.node[module].map[source] : 0u;
}
int32_t eng_att(uint32_t module, uint32_t input)
{
    return module < E.nmod && input < 2u ? E.node[module].att[input] : 0;
}

void eng_set_param(uint32_t module, uint32_t param, int32_t q16)
{
    if (module < E.nmod && param < DEFS[E.node[module].type].npar)
        E.node[module].par[param] = q16;
}

/* for the knobs: a parameter moved by `clicks` steps of 1/100 of its range (octaves for the cutoff) */
int32_t eng_step_param(uint32_t module, uint32_t j, int32_t clicks, int32_t unit_per_click)
{
    const def_t *d;
    if (module >= E.nmod || j >= DEFS[E.node[module].type].npar)
        return 0;
    d = &DEFS[E.node[module].type];
    return value_of(d, j, unit_of(d, j, E.node[module].par[j]) + clicks * unit_per_click);
}

int eng_param_is_log(uint32_t module, uint32_t j)
{
    return module < E.nmod && j < DEFS[E.node[module].type].npar && DEFS[E.node[module].type].plog && DEFS[E.node[module].type].plog[j];
}

/* the value the module used in the last block: the base plus what the parameter inputs added */
int32_t eng_get_eff(uint32_t module, uint32_t param)
{
    return module < E.nmod && param < DEFS[E.node[module].type].npar ? E.node[module].eff[param] : 0;
}

int32_t eng_get_param(uint32_t module, uint32_t param)
{
    return module < E.nmod && param < DEFS[E.node[module].type].npar ? E.node[module].par[param] : 0;
}

int eng_find(uint32_t type)
{
    uint32_t i;
    if (!E.loaded)
        return -1;
    for (i = 0; i < E.nmod; i++)
        if (E.node[i].type == type)
            return (int)i;
    return -1;
}

/* ------------------------------------------------------------------ voice (mono, last note priority) */

static void update_voice(void)
{
    if (E.nheld) {
        int32_t v = ((int32_t)E.held[E.nheld - 1].note - 60) * 32768;      /* (note - 60) / 12 octaves = k * 65536 / 12 */
        E.voice.pitch = (v >= 0 ? v + 3 : v - 3) / 6;
        E.voice.vel = E.held[E.nheld - 1].vel;
        E.voice.gate = ENG_ONE;
    } else {
        E.voice.gate = 0;
    }
}

void eng_note_off(uint32_t note)
{
    uint32_t i, k = 0;
    for (i = 0; i < E.nheld; i++)
        if (E.held[i].note != note)
            E.held[k++] = E.held[i];
    E.nheld = (uint8_t)k;
    update_voice();
}

void eng_note_on(uint32_t note, int32_t vel_q16)
{
    eng_note_off(note);
    if (E.nheld == MAX_HELD) {
        uint32_t i;
        for (i = 1; i < MAX_HELD; i++)
            E.held[i - 1] = E.held[i];
        E.nheld--;
    }
    E.held[E.nheld].note = (uint8_t)note;
    E.held[E.nheld].vel = vel_q16;
    E.nheld++;
    update_voice();
}

void eng_clock_tick(void)
{
    clk_ticks++;
}

void eng_all_notes_off(void)
{
    E.nheld = 0;
    E.voice.gate = 0;
}

/* ------------------------------------------------------------------ modules */

#define EF(nd, name) ((nd)->eff[name])

static void fill(sig_t *o, int32_t v, uint32_t n)
{
    uint32_t i;
    for (i = 0; i < n; i++)
        o[i] = v;
}

static void m_fm1(node_t *nd, uint32_t n)
{
    fill(nd->out[FM1_O_PITCH], E.voice.pitch, n);
    fill(nd->out[FM1_O_GATE], E.voice.gate, n);
    fill(nd->out[FM1_O_VEL], E.voice.vel, n);
    fill(nd->out[FM1_O_K1], EF(nd, FM1_P_K1), n);
    fill(nd->out[FM1_O_K2], EF(nd, FM1_P_K2), n);
    fill(nd->out[FM1_O_K3], EF(nd, FM1_P_K3), n);
    fill(nd->out[FM1_O_K4], EF(nd, FM1_P_K4), n);
    fill(nd->out[FM1_O_ROOT], E.voice.root, n);
    {                                   /* clock: a pulse of half a block per block that saw a tick; nothing without a source */
        uint32_t hi = E.clk_seen != clk_ticks ? (n + 1u) / 2u : 0u, i;
        E.clk_seen = clk_ticks;
        for (i = 0; i < n; i++)
            nd->out[FM1_O_CLOCK][i] = i < hi ? ENG_ONE : 0;
    }
}

static void m_osc_variant(node_t *nd, uint32_t n, int variant)
{
    const sig_t *pitch = nd->in[OSC_I_PITCH], *pm = nd->in[OSC_I_PM];
    sig_t *out = nd->out[OSC_O_OUT];
    int32_t shape_q = variant == 0 || variant == 3 ? clampi(EF(nd, OSC_P_PW), 3277, 62259) :
                      variant == 4 || variant == 5 ? clampi(EF(nd, OSC_P_PW), 0, 65536) :
                      clampi(EF(nd, OSC_P_PW), 655, 64881);                /* G2 Shape: 1..99% */
    int32_t pw_q = variant == 0 || variant == 3 ? shape_q :
                   clampi(shape_q <= 32768 ? shape_q : 65536 - shape_q, 655, 32768);
    uint32_t pw = (uint32_t)pw_q << 16, phase = nd->s.osc.phase, i;
    int32_t base = EF(nd, OSC_P_COARSE) / 12 + EF(nd, OSC_P_FINE) / 1200;
    int32_t wave_q = variant == 5 ? clampi(EF(nd, OSC_P_WAVE), 0, 7 << 16) :
                     variant == 0 || variant == 3 || variant == 4 ? clampi(EF(nd, OSC_P_WAVE), 0, 3 << 16) :
                     clampi(EF(nd, OSC_P_WAVE), 0, (variant == 1 ? 4 : 5) << 16);
    int32_t kind = variant == 0 || variant == 3 || variant == 4 || variant == 5 ? wave_q >> 16 : (wave_q + 32768) >> 16, mix = 0;
    int32_t idx = EF(nd, OSC_P_PM), lvl = EF(nd, OSC_P_LEVEL);
    if (variant == 0) {
        if (kind > 2)
            kind = 2;
        mix = wave_q - (kind << 16);                                        /* base oscillator morphs between waves */
    }
    for (i = 0; i < n; i++) {
        uint32_t dt = exp2_scale(INC_C4, pitch[i] + base), ph;
        if (dt > DT_MAX)
            dt = DT_MAX;
        phase += dt;
        ph = phase;
        if (idx > 0)
            ph += (uint32_t)(((int64_t)mul16(idx, pm[i]) * TURN_PER_RAD) >> 16);
        int32_t a;
        if (variant == 0) {
            a = wave(kind, ph, dt, pw);
            if (mix == ENG_ONE)
                a = wave(kind + 1, ph, dt, pw);
            else if (mix)
                a += mul16(wave(kind + 1, ph, dt, pw) - a, mix);
        } else if (variant == 3) {
            a = wave(kind, ph, dt, pw);
        } else if (variant == 5) {
            uint32_t amount = (uint32_t)(shape_q - 32768) * 65536u / 32113u;
            if (kind <= 3) {
                int32_t raw = sin_turn(ph * (uint32_t)(kind + 1));
                int32_t raw3 = mul16(mul16(raw, raw), raw);
                int32_t shaped = raw + mul16(raw - raw3, (int32_t)amount);
                a = mul16(raw, 65536 - (int32_t)amount) + mul16(shaped, (int32_t)amount);
            }
            else if (kind == 4)
                a = wave(1, ph, dt, 0x80000000u) + mul16(wave(2, ph, dt, 0x80000000u) - wave(1, ph, dt, 0x80000000u), (int32_t)amount);
            else if (kind == 5) {
                uint32_t off = (uint32_t)(((uint64_t)amount * 0x40000000u) >> 16);
                a = (wave(2, ph, dt, 0x80000000u) + wave(2, ph + off, dt, 0x80000000u)) / 2;
            } else
                a = wave(3, ph, dt, (uint32_t)clampi(65536 - shape_q, 655, 64881));
        } else if (variant == 4) {
            uint32_t shape_pw = kind == 3 ? (uint32_t)clampi(65536 - shape_q, 655, 64881) : 0x80000000u;
            int32_t raw = wave(kind, ph, dt, shape_pw);
            /* cubic soft-fold approximation: Shape increases the distance
             * from the centre toward a sharper, more pulse-like waveform. */
            int32_t raw3 = mul16(mul16(raw, raw), raw);
            int32_t shaped = raw + mul16(raw - raw3, shape_q);
            a = mul16(raw, 65536 - shape_q) + mul16(shaped, shape_q);
        } else if (variant == 1 && kind == 4) {
            a = dual_saw(ph, dt, (uint32_t)shape_q);
        } else if (variant == 1 && kind == 3) {
            a = wave(3, ph, dt, pw);
        } else if (variant == 2 && kind >= 4) {
            a = wave(3, ph, dt, kind == 4 ? 16384u << 16 : 6554u << 16);
        } else {
            a = wave(kind, ph, dt, 0x80000000u);
        }
        out[i] = mul16(a, lvl);
    }
    nd->s.osc.phase = phase;
}

static void m_osc(node_t *nd, uint32_t n) { m_osc_variant(nd, n, 0); }
static void m_osc_phase(node_t *nd, uint32_t n) { m_osc_variant(nd, n, 3); }
static void m_osc_shape_a(node_t *nd, uint32_t n) { m_osc_variant(nd, n, 4); }
static void m_osc_shape_b(node_t *nd, uint32_t n) { m_osc_variant(nd, n, 5); }

static void m_osc_dual(node_t *nd, uint32_t n)
{
    const sig_t *pitch = nd->in[0], *pw_in = nd->in[1], *phase_in = nd->in[2];
    sig_t *out = nd->out[0];
    uint32_t phase = nd->s.osc.phase, i;
    int32_t base = EF(nd, 0) / 12 + EF(nd, 1) / 1200;
    int32_t sqr = EF(nd, 2), saw = EF(nd, 3), sub = EF(nd, 4);
    uint32_t pw = (uint32_t)clampi(EF(nd, 5), 655, 64881);
    int32_t saw_phase = EF(nd, 6), soft = EF(nd, 7);
    for (i = 0; i < n; i++) {
        uint32_t dt = exp2_scale(INC_C4, pitch[i] + base), ph, sh;
        if (dt > DT_MAX) dt = DT_MAX;
        phase += dt; ph = phase;
        uint32_t pwi = (uint32_t)clampi((int32_t)pw + (int32_t)(pw_in[i] >> 2), 655, 64881);
        sh = ph + (uint32_t)(saw_phase << 16) + (uint32_t)(phase_in[i] >> 2);
        int32_t pulse = wave(3, ph, dt, pwi);
        int32_t sv = wave(2, sh, dt, 0x80000000u);
        int32_t uv = wave(3, ph >> 1, dt >> 1, 0x80000000u);
        if (soft) uv = mul16(uv, 45875);
        out[i] = mul16(pulse, sqr) + mul16(sv, saw) + mul16(uv, sub);
    }
    nd->s.osc.phase = phase;
}
static void m_osc_b(node_t *nd, uint32_t n) { m_osc_variant(nd, n, 1); }
static void m_osc_d(node_t *nd, uint32_t n) { m_osc_variant(nd, n, 2); }

static const uint32_t CHIP_DUTY[4] = {0x20000000u, 0x40000000u, 0x80000000u, 0xC0000000u};   /* pulse 12.5, 25, 50, 75 % */

/* a 4 bit level 0..15 as a signal -1..1 (the same integer steps as chipLevel in modules.ts) */
static inline int32_t chip_level(uint32_t v) { return ((int32_t)(2u * v) - 15) * 65536 / 15; }

/* The chip oscillator (modules.ts chip): pulse widths, the NES triangle / the Game Boy's wave, the noise LFSR; a fast arpeggio over a chord. */
static void m_chip(node_t *nd, uint32_t n)
{
    const sig_t *pitch = nd->in[CHIP_I_PITCH];
    sig_t *out = nd->out[CHIP_O_OUT];
    int gb = round_q16(EF(nd, CHIP_P_CHIP)) == 1, arp = EF(nd, CHIP_P_ARP) >= 32768;
    int32_t shape = clampi(round_q16(EF(nd, CHIP_P_SHAPE)), 0, 6), chord = clampi(round_q16(EF(nd, CHIP_P_CHORD)), 0, CHIP_NCHORD - 1);
    int32_t base = EF(nd, CHIP_P_COARSE) / 12 + EF(nd, CHIP_P_FINE) / 1200, lvl = EF(nd, CHIP_P_LEVEL);
    uint32_t arp_inc = (uint32_t)(((uint64_t)(uint32_t)EF(nd, CHIP_P_SPEED) << 16) / ENG_SR), len = CHIP_CHORD_LEN[chord];
    uint32_t phase = nd->s.chip.phase, nclk = nd->s.chip.noise_clock, aph = nd->s.chip.arp, lfsr = nd->s.chip.lfsr, step = nd->s.chip.step, i;
    for (i = 0; i < n; i++) {
        uint32_t dt, semis = 0;
        int32_t v;
        if (arp) {
            uint32_t a = aph + arp_inc;
            if (a < aph)
                step = (step + 1u) % len;
            aph = a;
            semis = CHIP_CHORD_NOTE[chord][step % len];
        }
        dt = exp2_scale(INC_C4, pitch[i] + base + (int32_t)((semis << 16) / 12u));
        if (dt > DT_MAX)
            dt = DT_MAX;
        phase += dt;
        if (shape <= 3) {
            v = phase < CHIP_DUTY[shape] ? ENG_ONE : -ENG_ONE;
        } else if (shape == 4) {
            uint32_t idx = phase >> 27;
            v = gb ? chip_level(CHIP_GB_WAVE[idx]) : chip_level(idx < 16u ? 15u - idx : idx - 16u);
        } else {
            uint64_t t = (uint64_t)nclk + ((uint64_t)dt * CHIP_NOISE_MUL);
            uint32_t k = (uint32_t)(t >> 32);
            nclk = (uint32_t)t;
            if (k > 8u)
                k = 8u;
            while (k--) {
                int sh = shape == 6;
                uint32_t fb = (lfsr ^ (lfsr >> (sh && !gb ? 6 : 1))) & 1u;
                lfsr = (lfsr >> 1) | (fb << 14);
                if (gb && sh)
                    lfsr = (lfsr & ~(1u << 6)) | (fb << 6);
            }
            if (!lfsr)
                lfsr = 0x7fffu;                         /* GB short mode can run into the all-zero state, which never leaves it */
            v = (lfsr & 1u) ? -ENG_ONE : ENG_ONE;
        }
        out[i] = mul16(v, lvl);
    }
    nd->s.chip.phase = phase;
    nd->s.chip.noise_clock = nclk;
    nd->s.chip.arp = aph;
    nd->s.chip.lfsr = (uint16_t)lfsr;
    nd->s.chip.step = (uint8_t)step;
}

static void lfo_cycle(node_t *nd)
{
    nd->s.lfo.seed = nd->s.lfo.seed * 1664525u + 1013904223u;
    nd->s.lfo.held = (int32_t)(nd->s.lfo.seed >> 15) - ENG_ONE;
}

/* free: rate in Hz. sync: one cycle per note length (DELAY_DIV_NUM / DELAY_DIV_DEN, as the delay) that snaps to every n-th edge of clk
 * (24 ppqn, n = ticks per cycle), runs at the measured clock speed in between and at bpm when there is no clock. */
static void m_lfo(node_t *nd, uint32_t n)
{
    sig_t *out = nd->out[0];
    const sig_t *clk = nd->in[LFO_I_CLK], *rst = nd->in[LFO_I_RESET];
    uint32_t dtfree = (uint32_t)(((uint64_t)(uint32_t)EF(nd, LFO_P_RATE) << 16) / ENG_SR), phase = nd->s.lfo.phase, i, dt;
    int32_t kind = round_q16(EF(nd, LFO_P_WAVE)), depth = EF(nd, LFO_P_DEPTH);
    int sync = EF(nd, LFO_P_SYNC) >= 32768;
    int32_t div = clampi((EF(nd, LFO_P_DIV) + 32768) >> 16, 0, DELAY_NDIV - 1), bpm = EF(nd, LFO_P_BPM);
    uint32_t per = 24u * DELAY_DIV_NUM[div] / DELAY_DIV_DEN[div], dtbpm;
    if (bpm < 65536)
        bpm = 65536;
    dtbpm = (uint32_t)(((uint64_t)(uint32_t)bpm * DELAY_DIV_DEN[div] << 16) / (60u * DELAY_DIV_NUM[div] * ENG_SR));
    for (i = 0; i < n; i++) {
        uint32_t prev = phase;
        int32_t w;
        int c = clk[i] >= 32768, r = rst[i] >= 32768, live;
        if (nd->s.lfo.since < ENG_SR)
            nd->s.lfo.since++;
        if (c && !nd->s.lfo.clk_hi) {
            int32_t d8 = (int32_t)(nd->s.lfo.since << 8);
            if (nd->s.lfo.since >= ENG_SR / 2)
                nd->s.lfo.interval = 0;
            else
                nd->s.lfo.interval = nd->s.lfo.interval > 0 ? nd->s.lfo.interval + (d8 - nd->s.lfo.interval) / 8 : d8;
            nd->s.lfo.since = 0;
            if (sync && ++nd->s.lfo.ticks >= per) {
                nd->s.lfo.ticks = 0;
                phase = prev = 0;
                lfo_cycle(nd);
            }
        }
        nd->s.lfo.clk_hi = (uint8_t)c;
        if (r && !nd->s.lfo.rst_hi) {
            phase = prev = 0;
            nd->s.lfo.ticks = 0;
            lfo_cycle(nd);
        }
        nd->s.lfo.rst_hi = (uint8_t)r;
        live = sync && nd->s.lfo.interval > 0 && nd->s.lfo.since < ENG_SR / 2;
        dt = !sync ? dtfree : live ? (uint32_t)((1ull << 40) / ((uint64_t)per * (uint32_t)nd->s.lfo.interval)) : dtbpm;
        phase += dt;
        if (phase < prev) {
            if (live)
                phase = 0xFFFFFFFFu;        /* wait for the clock's next cycle start */
            else
                lfo_cycle(nd);              /* a new cycle: sample & hold takes a new random value */
        }
        w = kind == 4 ? nd->s.lfo.held : wave(kind, phase, dt, 0x80000000u);
        out[i] = mul16(w, depth);
    }
    nd->s.lfo.phase = phase;
}

static void m_noise(node_t *nd, uint32_t n)
{
    sig_t *out = nd->out[0];
    uint32_t seed = nd->s.noise.seed, i;
    int32_t lvl = EF(nd, 0);
    for (i = 0; i < n; i++) {
        seed = seed * 1664525u + 1013904223u;
        out[i] = mul16((int32_t)(seed >> 15) - ENG_ONE, lvl);
    }
    nd->s.noise.seed = seed;
}

static void m_metal_noise(node_t *nd, uint32_t n)
{
    sig_t *out = nd->out[0];
    uint32_t seed = nd->s.noise.seed, i;
    int32_t lvl = EF(nd, 0), color = EF(nd, 1), prev = 0;
    for (i = 0; i < n; i++) {
        seed = seed * 1664525u + 1013904223u;
        int32_t white = (int32_t)(seed >> 15) - ENG_ONE;
        int32_t metal = white - mul16(prev, 13107 + mul16(color, 45875));
        prev = white;
        out[i] = mul16(white + mul16(metal - white, color), lvl);
    }
    nd->s.noise.seed = seed;
}

static void m_const(node_t *nd, uint32_t n) { fill(nd->out[0], EF(nd, 0), n); }

static void m_scale(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[SCALE_I_IN];
    sig_t *out = nd->out[0];
    int32_t g = EF(nd, SCALE_P_GAIN), o = EF(nd, SCALE_P_OFFSET);
    uint32_t i;
    for (i = 0; i < n; i++)
        out[i] = mul16(in[i], g) + o;
}

static void m_transpose(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[TRANSPOSE_I_PITCH];
    sig_t *out = nd->out[0];
    int32_t shift = EF(nd, TRANSPOSE_P_SEMI) / 12 + EF(nd, TRANSPOSE_P_FINE) / 1200;      /* semitones and cents in octaves, as the oscillator's coarse / fine */
    uint32_t i;
    for (i = 0; i < n; i++)
        out[i] = in[i] + shift;
}

/* 1 - exp(-4.6 / max(t * sr, 1)) in Q30, t in seconds Q16 */
static int32_t env_rate(int32_t t_q16)
{
    uint64_t tsr = ((uint64_t)(uint32_t)t_q16 * ENG_SR) >> 8;        /* samples, Q8 */
    uint64_t y;
    if (tsr < 256u)
        tsr = 256u;
    y = 1264438371942ull / tsr;                                       /* 4.6 in Q30 / samples */
    if (y < (1ull << 26)) {                                           /* series: y - y^2/2 + y^3/6 - y^4/24 */
        int64_t y2 = (int64_t)((y * y) >> 30), y3 = (y2 * (int64_t)y) >> 30, y4 = (y3 * (int64_t)y) >> 30;
        return (int32_t)((int64_t)y - y2 / 2 + y3 / 6 - y4 / 24);
    } else {                                                          /* exp(-y) = 2^(-y log2 e) */
        uint64_t z = (y * 1549082005ull) >> 30;                       /* Q30 */
        uint32_t n = (uint32_t)(z >> 30), f = (uint32_t)z & 0x3FFFFFFFu, i = f >> 22, r = (f >> 14) & 255u;
        uint32_t e31 = EXPN_T[i] - (uint32_t)(((uint64_t)(EXPN_T[i] - EXPN_T[i + 1u]) * r) >> 8);
        uint32_t e30 = n >= 31u ? 0u : e31 >> (n + 1u);
        return (int32_t)(1u << 30) - (int32_t)e30;
    }
}

static void m_adsr(node_t *nd, uint32_t n)
{
    const sig_t *gate = nd->in[ADSR_I_GATE];
    sig_t *out = nd->out[0];
    int32_t ad = env_rate(EF(nd, ADSR_P_D)), ar = env_rate(EF(nd, ADSR_P_R));
    uint64_t asr = ((uint64_t)(uint32_t)EF(nd, ADSR_P_A) * ENG_SR) >> 8;
    int32_t ainc, sus = EF(nd, ADSR_P_S) << 14, v = nd->s.adsr.v;
    uint8_t stage = nd->s.adsr.stage, prev = nd->s.adsr.prev;
    uint32_t i;
    if (asr < 256u)
        asr = 256u;
    ainc = (int32_t)((1ull << 38) / asr);
    for (i = 0; i < n; i++) {
        uint8_t g = gate[i] > 32768 ? 1 : 0;
        if (g && !prev)
            stage = 1;
        else if (!g && prev)
            stage = 4;
        prev = g;
        switch (stage) {
        case 1:
            v += ainc;
            if (v >= (1 << 30)) {
                v = 1 << 30;
                stage = 2;
            }
            break;
        case 2: {
            int32_t d = sus - v;
            v += mulq(d, ad, 30);
            d = sus - v;
            if ((d < 0 ? -d : d) < 107374)
                stage = 3;
            break;
        }
        case 3:
            v = sus;
            break;
        case 4:
            v -= mulq(v, ar, 30);
            if (v < 107374) {
                v = 0;
                stage = 0;
            }
            break;
        }
        out[i] = v >> 14;
    }
    nd->s.adsr.v = v;
    nd->s.adsr.stage = stage;
    nd->s.adsr.prev = prev;
}

static void m_env_multi(node_t *nd, uint32_t n)
{
    const sig_t *gate = nd->in[ENV_MULTI_I_GATE];
    sig_t *out = nd->out[ENV_MULTI_O_ENV];
    int32_t v = nd->s.env_multi.v;
    uint8_t stage = nd->s.env_multi.stage, prev = nd->s.env_multi.prev;
    uint32_t i;
    for (i = 0; i < n; i++) {
        uint8_t g = gate[i] > 32768 ? 1 : 0;
        if (g && !prev) { stage = 1; v = 0; }
        else if (!g && prev) { stage = 0; v = 0; }
        prev = g;
        if (stage >= 1 && stage <= 4) {
            uint32_t li = (uint32_t)(stage - 1) * 2u;
            int32_t target = EF(nd, li) << 14;
            int32_t rate = env_rate(EF(nd, li + 1u));
            int32_t d = target - v;
            v += mulq(d, rate, 30);
            d = target - v;
            if ((d < 0 ? -d : d) < 107374 && stage < 4)
                stage++;
        }
        out[i] = v >> 14;
    }
    nd->s.env_multi.v = v;
    nd->s.env_multi.stage = stage;
    nd->s.env_multi.prev = prev;
}

static void m_vca(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[VCA_I_IN], *cv = nd->in[VCA_I_CV];
    sig_t *out = nd->out[0];
    int32_t g = EF(nd, VCA_P_GAIN);
    uint32_t i;
    if (!(nd->conn & (1u << VCA_I_CV)))
        for (i = 0; i < n; i++)
            out[i] = mul16(in[i], g);
    else
        for (i = 0; i < n; i++)
            out[i] = mul16(mul16(in[i], cv[i]), g);
}

/* G2-style soft clipper. Amount is a dry/wet control in Q16.16. */
static void m_overdrive(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[OVERDRIVE_I_IN];
    sig_t *out = nd->out[OVERDRIVE_O_OUT];
    int32_t amount = EF(nd, OVERDRIVE_P_AMOUNT);
    int32_t gain = ENG_ONE + mul16(amount, 15 * ENG_ONE);
    uint32_t i;
    for (i = 0; i < n; i++) {
        int32_t dry = in[i];
        int32_t driven = mul16(dry, gain);
        int32_t mag = driven < 0 ? -driven : driven;
        int32_t den = ENG_ONE + mag;
        int32_t clipped = den ? (int32_t)(((int64_t)driven * ENG_ONE) / den) : 0;
        out[i] = dry + mul16(clipped - dry, amount);
    }
}

typedef struct {
    int32_t g, a1, a2, a3;
} svf_coef_t;

/* the coefficients of one stage for the tan() warped cutoff g */
static void svf_stage(svf_coef_t *c, int32_t g, int32_t k24)
{
    int32_t den = (1 << 24) + mulq(g, g + k24, 24);
    c->g = g;
    c->a1 = recip24(den);
    c->a2 = mulq(g, c->a1, 24);
    c->a3 = mulq(g, c->a2, 24);
}

/* the warped cutoff g = tan(pi fc / sr) for a cutoff given as a phase increment (cutoff / sr in u32 turns) */
static int32_t svf_g(uint32_t rinc)
{
    uint32_t i, fr;
    int32_t t0, t1;
    if (rinc > DT_MAX)
        rinc = DT_MAX;
    i = rinc >> 22;
    fr = (rinc >> 6) & 0xFFFFu;
    t0 = TAN_T[i];
    t1 = TAN_T[i + 1u];
    return t0 + (int32_t)(((int64_t)(t1 - t0) * fr) >> 16);
}

#define SQRT2_24 23726566   /* stage 2's k: sqrt(2) in Q24 (Q 0.7), the resonance comes from stage 1 only */

/* Two stages: stage 1 (12 dB) gives lp12, bp, hp; stage 2 filters lp12 again (lp24); mix fades lp24 -> hp by morph.
 * The integrator states are Q20 (+-2048: room for the resonance peak), the signals Q16; products are rounded.
 * Key tracking moves the cutoff by the voice pitch (octaves, C4 = as set), like the host engine, once per block. */
static void m_filter(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[FILTER_I_IN], *cv = nd->in[FILTER_I_CV], *mo = nd->in[FILTER_I_MORPH];
    sig_t *lp = nd->out[FILTER_O_LP12], *bp = nd->out[FILTER_O_BP], *hp = nd->out[FILTER_O_HP];
    sig_t *lp24 = nd->out[FILTER_O_LP24], *mix = nd->out[FILTER_O_MIX];
    int32_t k24 = (2 << 24) - mulq(EF(nd, FILTER_P_RES), 33218888, 16);   /* 2 - 1.98 res */
    int32_t cvamt = EF(nd, FILTER_P_CVAMT), ic1 = nd->s.flt.ic1, ic2 = nd->s.flt.ic2, jc1 = nd->s.flt.jc1, jc2 = nd->s.flt.jc2;
    int32_t morph = EF(nd, FILTER_P_MORPH), tr = EF(nd, FILTER_P_TRACK) >= 32768 ? E.voice.pitch : 0;
    uint32_t base = (uint32_t)(((uint64_t)(uint32_t)EF(nd, FILTER_P_CUTOFF) << 16) / ENG_SR), i;
    svf_coef_t c, d;
    int fixed = !(nd->conn & (1u << FILTER_I_CV));
    int msig = nd->conn & (1u << FILTER_I_MORPH);
    if (tr)
        base = exp2_scale(base, tr);
    if (fixed) {
        int32_t g = svf_g(base);
        svf_stage(&c, g, k24);
        svf_stage(&d, g, SQRT2_24);
    }
    for (i = 0; i < n; i++) {
        int32_t v0 = in[i] << 4, v3, v1, v2, w3, w1, w2, h, m;               /* Q20 */
        if (!fixed) {
            int32_t g = svf_g(exp2_scale(base, mul16(cv[i], cvamt)));
            svf_stage(&c, g, k24);
            svf_stage(&d, g, SQRT2_24);
        }
        v3 = v0 - ic2;
        v1 = mulr(c.a1, ic1, 24) + mulr(c.a2, v3, 24);
        v2 = ic2 + mulr(c.a2, ic1, 24) + mulr(c.a3, v3, 24);
        ic1 = clampi(2 * v1 - ic1, -(1 << 30), 1 << 30);
        ic2 = clampi(2 * v2 - ic2, -(1 << 30), 1 << 30);
        h = v0 - mulr(v1, k24, 24) - v2;
        w3 = v2 - jc2;
        w1 = mulr(d.a1, jc1, 24) + mulr(d.a2, w3, 24);
        w2 = jc2 + mulr(d.a2, jc1, 24) + mulr(d.a3, w3, 24);
        jc1 = clampi(2 * w1 - jc1, -(1 << 30), 1 << 30);
        jc2 = clampi(2 * w2 - jc2, -(1 << 30), 1 << 30);
        m = clampi(msig ? morph + mo[i] : morph, 0, 65536);
        lp[i] = (v2 + 8) >> 4;
        bp[i] = (v1 + 8) >> 4;
        hp[i] = (h + 8) >> 4;
        lp24[i] = (w2 + 8) >> 4;
        mix[i] = (w2 + mul16(h - w2, m) + 8) >> 4;
    }
    nd->s.flt.ic1 = ic1;
    nd->s.flt.ic2 = ic2;
    nd->s.flt.jc1 = jc1;
    nd->s.flt.jc2 = jc2;
}

/* Compact G2 filter-family variants.  They deliberately share the FM-1's
 * bounded state-variable storage while exposing distinct low-pass, high-pass,
 * and simultaneous multi-mode outputs. */
static inline int32_t g2_filter_g(node_t *nd, uint32_t i, const sig_t *cv)
{
    int32_t hz = EF(nd, 0);
    if (nd->conn & (1u << 1)) hz = (int32_t)(((int64_t)hz * (65536 + cv[i])) >> 16);
    hz = clampi(hz, 1310720, 1048576000);
    return clampi((int32_t)(((int64_t)hz * 4) / ENG_SR), 1, 65536);
}

static void m_g2_filter(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[G2_FILTER_I_IN], *cv = nd->in[G2_FILTER_I_CV];
    sig_t *out = nd->out[0];
    int32_t lp = nd->s.flt.ic1, lp2 = nd->s.flt.ic2, res = EF(nd, G2_FILTER_P_RES);
    uint32_t i; int stages = 1 + (EF(nd, G2_FILTER_P_SLOPE) >> 16);
    if (stages > 6) stages = 6;
    for (i = 0; i < n; i++) {
        int32_t g = g2_filter_g(nd, i, cv), x = in[i], resonance = mul16(res, 62259), y = clampi(x - mul16(lp2, resonance), -4 * ENG_ONE, 4 * ENG_ONE), k;
        for (k = 0; k < stages; k++) {
            int32_t *state = k == 0 ? &lp : &lp2;
            *state += mul16(y - *state, g);
            y = *state;
        }
        out[i] = y;
    }
    nd->s.flt.ic1 = lp; nd->s.flt.ic2 = lp2;
}

static void m_g2_hpf(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[G2_HPF_I_IN], *cv = nd->in[G2_HPF_I_CV];
    sig_t *out = nd->out[0];
    int32_t lp = nd->s.flt.ic1, lp2 = nd->s.flt.ic2, res = EF(nd, G2_HPF_P_RES);
    uint32_t i; int stages = 1 + (EF(nd, G2_HPF_P_SLOPE) >> 16);
    if (stages > 6) stages = 6;
    for (i = 0; i < n; i++) {
        int32_t g = g2_filter_g(nd, i, cv), x = in[i], resonance = mul16(res, 62259), y = clampi(x - mul16(lp2, resonance), -4 * ENG_ONE, 4 * ENG_ONE), k;
        for (k = 0; k < stages; k++) {
            int32_t *state = k == 0 ? &lp : &lp2;
            *state += mul16(y - *state, g);
            y = *state;
        }
        out[i] = x - y;
    }
    nd->s.flt.ic1 = lp; nd->s.flt.ic2 = lp2;
}

static void m_g2_mmf(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[G2_MMF_I_IN], *cv = nd->in[G2_MMF_I_CV], *rv = nd->in[G2_MMF_I_RES];
    int32_t *hp = nd->out[G2_MMF_O_HP], *bp = nd->out[G2_MMF_O_BP], *lp = nd->out[G2_MMF_O_LP];
    int32_t low = nd->s.flt.ic1, band = nd->s.flt.ic2, res = EF(nd, G2_MMF_P_RES); uint32_t i;
    for (i = 0; i < n; i++) {
        int32_t g = g2_filter_g(nd, i, cv), damp = clampi(65536 - res - mul16(rv[i], 16384), 3277, 65536);
        int32_t high = in[i] - low - mul16(band, damp);
        band += mul16(high, g); low += mul16(band, g);
        hp[i] = high; bp[i] = band; lp[i] = low;
    }
    nd->s.flt.ic1 = low; nd->s.flt.ic2 = band;
}

/* Classic G2 low-pass: a compact two-pole ladder-style response with a
 * bounded resonant feedback path. The optional third pole supplies the 18/24
 * dB slopes without adding state. */
static void m_g2_classic(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[G2_CLASSIC_I_IN], *cv = nd->in[G2_CLASSIC_I_CV];
    sig_t *out = nd->out[0];
    int32_t lp = nd->s.flt.ic1, lp2 = nd->s.flt.ic2, res = EF(nd, G2_CLASSIC_P_RES);
    uint32_t i; int stages = 2 + (EF(nd, G2_CLASSIC_P_SLOPE) >> 16);
    if (stages > 4) stages = 4;
    for (i = 0; i < n; i++) {
        int32_t g = g2_filter_g(nd, i, cv), x = in[i];
        int32_t resonance = mul16(res, 62915); /* just under unity */
        int32_t drive = clampi(x - mul16(lp2, resonance), -2 * ENG_ONE, 2 * ENG_ONE);
        /* softens the ladder's feedback peak without a lookup table */
        drive -= mul16(drive, mul16(drive < 0 ? -drive : drive, 8192));
        lp += mul16(drive - lp, g);
        lp2 += mul16(lp - lp2, g);
        int32_t y = lp2;
        if (stages >= 3) y += mul16(lp2 - y, g);
        if (stages >= 4) y += mul16(lp2 - y, g);
        out[i] = clampi(y, -ENG_ONE, ENG_ONE);
    }
    nd->s.flt.ic1 = lp; nd->s.flt.ic2 = lp2;
}

static void m_lev_amp(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[LEV_AMP_I_IN]; sig_t *out = nd->out[LEV_AMP_O_OUT];
    int32_t gain = EF(nd, LEV_AMP_P_GAIN); uint32_t i;
    for (i = 0; i < n; i++) out[i] = mul16(in[i], gain);
}

static void m_lev_add(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[LEV_ADD_I_IN], *off = nd->in[LEV_ADD_I_OFFSET];
    sig_t *out = nd->out[LEV_ADD_O_OUT]; int32_t amount = EF(nd, LEV_ADD_P_AMOUNT); uint32_t i;
    for (i = 0; i < n; i++) out[i] = in[i] + mul16(off[i], amount);
}

static void m_lev_conv(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[LEV_CONV_I_IN]; sig_t *out = nd->out[LEV_CONV_O_OUT];
    int32_t mode = EF(nd, LEV_CONV_P_MODE) >> 16; uint32_t i;
    for (i = 0; i < n; i++) {
        int32_t x = in[i], pos = x > 0 ? x : 0, neg = x < 0 ? x : 0;
        out[i] = mode == 1 ? pos : mode == 2 ? neg : mode == 3 ? -x : mode == 4 ? -pos : mode == 5 ? -neg : x;
    }
}

static void m_gate(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[GATE_I_IN]; sig_t *out = nd->out[GATE_O_OUT];
    int32_t threshold = EF(nd, GATE_P_THRESHOLD); uint32_t i;
    for (i = 0; i < n; i++) out[i] = in[i] > threshold ? ENG_ONE : 0;
}

static void m_logic_inv(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[LOGIC_INV_I_IN]; sig_t *out = nd->out[LOGIC_INV_O_OUT]; uint32_t i;
    for (i = 0; i < n; i++) out[i] = in[i] > ENG_ONE / 2 ? 0 : ENG_ONE;
}

static void m_pulse(node_t *nd, uint32_t n)
{
    const sig_t *trig = nd->in[PULSE_I_TRIG]; sig_t *out = nd->out[PULSE_O_OUT];
    uint32_t remain = nd->s.logic.remain, length = (uint32_t)(((int64_t)EF(nd, PULSE_P_TIME) * ENG_SR) / (1000 * ENG_ONE));
    uint8_t prev = nd->s.logic.prev; uint32_t i;
    if (!length) length = 1;
    for (i = 0; i < n; i++) {
        int hi = trig[i] > ENG_ONE / 2;
        if (hi && !prev) remain = length;
        prev = (uint8_t)hi;
        out[i] = remain ? ENG_ONE : 0;
        if (remain) remain--;
    }
    nd->s.logic.remain = remain; nd->s.logic.prev = prev;
}

static void m_clock_divider(node_t *nd, uint32_t n)
{
    const sig_t *clk = nd->in[CLOCK_DIVIDER_I_CLK]; sig_t *out = nd->out[CLOCK_DIVIDER_O_OUT];
    uint32_t div = (uint32_t)((EF(nd, CLOCK_DIVIDER_P_DIV) + ENG_ONE / 2) >> 16), count = nd->s.logic.count; uint8_t prev = nd->s.logic.prev; uint32_t i;
    if (!div) div = 1;
    for (i = 0; i < n; i++) {
        int hi = clk[i] > ENG_ONE / 2;
        out[i] = 0;
        if (hi && !prev && ++count >= div) { count = 0; out[i] = ENG_ONE; }
        prev = (uint8_t)hi;
    }
    nd->s.logic.count = (uint16_t)count; nd->s.logic.prev = prev;
}

static void m_switch(node_t *nd, uint32_t n)
{
    const sig_t *a = nd->in[SWITCH_I_A], *b = nd->in[SWITCH_I_B], *sel = nd->in[SWITCH_I_SEL];
    sig_t *out = nd->out[SWITCH_O_OUT]; uint32_t i;
    for (i = 0; i < n; i++) out[i] = sel[i] > ENG_ONE / 2 ? b[i] : a[i];
}

static void m_sample_hold(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[SAMPLE_HOLD_I_IN], *trig = nd->in[SAMPLE_HOLD_I_TRIG];
    sig_t *out = nd->out[SAMPLE_HOLD_O_OUT]; int track = (EF(nd, SAMPLE_HOLD_P_MODE) + ENG_ONE / 2) >> 16;
    int32_t held = nd->s.hold.held; uint8_t prev = nd->s.hold.prev; uint32_t i;
    for (i = 0; i < n; i++) {
        int hi = trig[i] > ENG_ONE / 2;
        if (track ? hi : (hi && !prev)) held = in[i];
        prev = (uint8_t)hi; out[i] = held;
    }
    nd->s.hold.held = held; nd->s.hold.prev = prev;
}

static void m_quantizer(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[QUANTIZER_I_IN]; sig_t *out = nd->out[QUANTIZER_O_OUT];
    int32_t range = (EF(nd, QUANTIZER_P_RANGE) + ENG_ONE / 2) >> 16;
    int32_t notes = (EF(nd, QUANTIZER_P_NOTES) + ENG_ONE / 2) >> 16; uint32_t i;
    if (range < 1) range = 1;
    if (notes < 1) notes = 1;
    for (i = 0; i < n; i++) {
        int64_t scaled = (int64_t)in[i] * 12 * range / 127;
        int32_t q = scaled >= 0 ? (int32_t)((scaled + ENG_ONE / 2) / ENG_ONE) : -(int32_t)((-scaled + ENG_ONE / 2) / ENG_ONE);
        { int32_t aq = q < 0 ? -q : q, quant = ((aq + notes / 2) / notes) * notes; if (q < 0) quant = -quant; out[i] = (int32_t)(((int64_t)quant * ENG_ONE) / 12); }
    }
}

static void m_glide(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[GLIDE_I_IN]; sig_t *out = nd->out[GLIDE_O_OUT];
    int32_t time = EF(nd, GLIDE_P_TIME), value = nd->s.glide.value; uint32_t i;
    int32_t step = time > 0 ? (int32_t)(((int64_t)ENG_ONE * ENG_ONE) / ((int64_t)time * ENG_SR)) : INT32_MAX;
    if (step < 1) step = 1;
    for (i = 0; i < n; i++) {
        int32_t delta = in[i] - value;
        if (delta > step) value += step;
        else if (delta < -step) value -= step;
        else value = in[i];
        out[i] = value;
    }
    nd->s.glide.value = value;
}

static void m_key_quantizer(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[KEY_QUANTIZER_I_IN]; sig_t *out = nd->out[KEY_QUANTIZER_O_OUT];
    int32_t range = (EF(nd, KEY_QUANTIZER_P_RANGE) + ENG_ONE / 2) >> 16;
    int evenly = (EF(nd, KEY_QUANTIZER_P_CAPTURE) + ENG_ONE / 2) >> 16;
    int notes[12], count = 0, j; uint32_t i;
    if (range < 1) range = 1;
    for (j = 0; j < 12; j++) if (EF(nd, KEY_QUANTIZER_P_NOTE_C + j) > ENG_ONE / 2) notes[count++] = j;
    if (!count) for (j = 0; j < 12; j++) notes[count++] = j;
    for (i = 0; i < n; i++) {
        int32_t semis = (int32_t)(((int64_t)in[i] * 12 * range) / (64 * ENG_ONE));
        int octave = semis / 12, frac = semis % 12, best = notes[0], k;
        if (frac < 0) { frac += 12; octave--; }
        if (evenly) best = notes[(frac * count + 6) / 12 >= count ? count - 1 : (frac * count + 6) / 12];
        else {
            int dist = 100;
            for (k = 0; k < count; k++) { int candidate = notes[k], d = candidate - frac; if (d < 0) d = -d; if (d < dist) { best = candidate; dist = d; } candidate = notes[k] + 12; d = candidate - frac; if (d < 0) d = -d; if (d < dist) { best = candidate; dist = d; } }
            if (frac > 6 && best == notes[0]) best += 12;
        }
        out[i] = (int32_t)(((int64_t)(octave * 12 + best) * ENG_ONE) / 12);
    }
}

static void m_partial_quantizer(node_t *nd, uint32_t n)
{
    static const int32_t log2q[32] = {0, 65536, 103872, 131072, 152169, 169206, 183809, 196608, 207590, 217706, 226717, 234944, 242512, 249518, 256039, 262144, 267878, 273280, 278392, 283242, 287856, 292253, 296458, 300480, 304339, 308048, 311580, 315054, 318373, 321575, 324678, 327680};
    const sig_t *in = nd->in[PARTIAL_QUANTIZER_I_IN]; sig_t *out = nd->out[PARTIAL_QUANTIZER_O_OUT];
    int32_t range = (EF(nd, PARTIAL_QUANTIZER_P_RANGE) + ENG_ONE / 2) >> 16; uint32_t i;
    if (range < 1) range = 1; if (range > 32) range = 32;
    for (i = 0; i < n; i++) {
        int32_t x = in[i] < -ENG_ONE ? -ENG_ONE : in[i] > ENG_ONE ? ENG_ONE : in[i];
        int part = 1 + (int)(((int64_t)(x < 0 ? -x : x) * (range - 1) + ENG_ONE / 2) / ENG_ONE);
        out[i] = x < 0 ? -log2q[part - 1] : log2q[part - 1];
    }
}

static void m_random(node_t *nd, uint32_t n)
{
    sig_t *out = nd->out[RANDOM_O_OUT];
    uint32_t seed = nd->s.random.seed, phase = nd->s.random.phase, i;
    int32_t value = nd->s.random.value, target = nd->s.random.target;
    int32_t depth = EF(nd, RANDOM_P_DEPTH);
    uint32_t inc = (uint32_t)(((uint64_t)(uint32_t)EF(nd, RANDOM_P_RATE) * ENG_ONE) / ENG_SR);
    if (!inc) inc = 1;
    for (i = 0; i < n; i++) {
        if (phase >= ENG_ONE) {
            value = target;
            seed = seed * 1664525u + 1013904223u;
            target = (int32_t)(seed >> 15) - ENG_ONE;
            phase -= ENG_ONE;
        }
        out[i] = mul16(value + (int32_t)(((int64_t)(target - value) * phase) >> 16), depth);
        phase += inc;
    }
    nd->s.random.seed = seed;
    nd->s.random.phase = phase;
    nd->s.random.value = value;
    nd->s.random.target = target;
}

static void m_random_clocked(node_t *nd, uint32_t n)
{
    const sig_t *trig = nd->in[RANDOM_CLOCKED_I_TRIG];
    sig_t *out = nd->out[RANDOM_CLOCKED_O_OUT];
    uint32_t seed = nd->s.random_clocked.seed, i;
    uint8_t prev = nd->s.random_clocked.prev;
    int32_t held = nd->s.random_clocked.held;
    int32_t depth = EF(nd, RANDOM_CLOCKED_P_DEPTH), offset = EF(nd, RANDOM_CLOCKED_P_OFFSET);
    for (i = 0; i < n; i++) {
        int hi = trig[i] > ENG_ONE / 2;
        if (hi && !prev) {
            seed = seed * 1664525u + 1013904223u;
            held = clampi(offset + mul16((int32_t)(seed >> 15) - ENG_ONE, depth), -ENG_ONE, ENG_ONE);
        }
        prev = (uint8_t)hi;
        out[i] = held;
    }
    nd->s.random_clocked.seed = seed;
    nd->s.random_clocked.prev = prev;
    nd->s.random_clocked.held = held;
}

static void m_logic_delay(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[LOGIC_DELAY_I_IN]; sig_t *out = nd->out[LOGIC_DELAY_O_OUT];
    int32_t mode = round_q16(EF(nd, LOGIC_DELAY_P_MODE));
    uint32_t delay = (uint32_t)(((int64_t)EF(nd, LOGIC_DELAY_P_TIME) * ENG_SR) / ENG_ONE);
    uint32_t i; uint8_t prev = nd->s.logic_delay.prev;
    if (delay < 1) delay = 1;
    for (i = 0; i < n; i++) {
        int hi = in[i] > ENG_ONE / 2, rising = hi && !prev, falling = !hi && prev;
        int schedule = mode == 2 ? (rising || falling) : mode == 0 ? rising : falling;
        if (schedule && nd->s.logic_delay.remain == 0) {
            nd->s.logic_delay.remain = delay;
            nd->s.logic_delay.pending = hi ? ENG_ONE : 0;
        }
        if (nd->s.logic_delay.remain && --nd->s.logic_delay.remain == 0)
            nd->s.logic_delay.out = nd->s.logic_delay.pending;
        if (mode == 0 && falling && nd->s.logic_delay.remain == 0)
            nd->s.logic_delay.out = 0;
        if (mode == 1 && rising && nd->s.logic_delay.remain == 0)
            nd->s.logic_delay.out = ENG_ONE;
        prev = (uint8_t)hi;
        out[i] = nd->s.logic_delay.out;
    }
    nd->s.logic_delay.prev = prev;
}

static void m_counter(node_t *nd, uint32_t n)
{
    const sig_t *clk = nd->in[COUNTER8_I_CLK], *rst = nd->in[COUNTER8_I_RST];
    uint32_t i; uint8_t prev = nd->s.counter.prev; uint16_t count = nd->s.counter.count;
    for (i = 0; i < n; i++) {
        int hi = clk[i] > ENG_ONE / 2;
        if (rst[i] > ENG_ONE / 2) count = 0;
        else if (hi && !prev) count = (uint16_t)((count + 1) & 255u);
        prev = (uint8_t)hi;
        nd->out[0][i] = count & 1u ? ENG_ONE : 0;
        nd->out[1][i] = count & 2u ? ENG_ONE : 0;
        nd->out[2][i] = count & 4u ? ENG_ONE : 0;
        nd->out[3][i] = count & 8u ? ENG_ONE : 0;
        nd->out[4][i] = count & 16u ? ENG_ONE : 0;
        nd->out[5][i] = count & 32u ? ENG_ONE : 0;
        nd->out[6][i] = count & 64u ? ENG_ONE : 0;
        nd->out[7][i] = count & 128u ? ENG_ONE : 0;
    }
    nd->s.counter.prev = prev; nd->s.counter.count = count;
}

static void m_seq_event(node_t *nd, uint32_t n)
{
    const sig_t *clk = nd->in[SEQ_EVENT_I_CLK], *rst = nd->in[SEQ_EVENT_I_RESET];
    uint32_t i; uint8_t prev = nd->s.seq_event.prev, index = nd->s.seq_event.index;
    int32_t value = nd->s.seq_event.value, length = clampi(round_q16(EF(nd, SEQ_EVENT_P_LENGTH)), 1, 16);
    int loop = EF(nd, SEQ_EVENT_P_LOOP) >= ENG_ONE / 2;
    for (i = 0; i < n; i++) {
        int hi = clk[i] > ENG_ONE / 2, reset = rst[i] > ENG_ONE / 2, gate = 0, eoc = 0;
        if (reset) { index = 0; value = EF(nd, SEQ_EVENT_P_STEP_1); }
        else if (hi && !prev) {
            value = EF(nd, SEQ_EVENT_P_STEP_1 + index); gate = 1;
            if (index + 1 >= length) { eoc = 1; index = loop ? 0 : (uint8_t)(length - 1); }
            else index++;
        }
        prev = (uint8_t)hi;
        nd->out[SEQ_EVENT_O_VALUE][i] = value;
        nd->out[SEQ_EVENT_O_GATE][i] = gate ? ENG_ONE : 0;
        nd->out[SEQ_EVENT_O_EOC][i] = eoc ? ENG_ONE : 0;
    }
    nd->s.seq_event.prev = prev; nd->s.seq_event.index = index; nd->s.seq_event.value = value;
}

static void m_zero_crossing(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[ZERO_CROSSING_I_IN]; sig_t *out = nd->out[ZERO_CROSSING_O_PULSE];
    int32_t threshold = EF(nd, ZERO_CROSSING_P_THRESHOLD), prev = nd->s.zero_crossing.prev;
    uint32_t i;
    for (i = 0; i < n; i++) {
        int crossing = in[i] >= threshold && prev < threshold;
        out[i] = crossing ? ENG_ONE : 0;
        prev = in[i];
    }
    nd->s.zero_crossing.prev = prev;
}

static void m_pitch_tracker(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[PITCH_TRACKER_I_IN]; sig_t *pitch = nd->out[PITCH_TRACKER_O_PITCH], *gate = nd->out[PITCH_TRACKER_O_GATE];
    int32_t threshold = EF(nd, PITCH_TRACKER_P_THRESHOLD), prev = nd->s.pitch_tracker.prev, value = nd->s.pitch_tracker.pitch;
    uint32_t min_hz = (uint32_t)clampi(EF(nd, PITCH_TRACKER_P_MIN_HZ) >> 16, 1, 1000);
    uint32_t max_hz = (uint32_t)clampi(EF(nd, PITCH_TRACKER_P_MAX_HZ) >> 16, (int32_t)min_hz, 4000);
    uint32_t lo = ENG_SR / max_hz, hi = ENG_SR / min_hz, samples = nd->s.pitch_tracker.samples;
    uint32_t period = nd->s.pitch_tracker.period, age = nd->s.pitch_tracker.age, i;
    if (lo < 1) lo = 1;
    for (i = 0; i < n; i++) {
        int crossing = in[i] >= threshold && prev < threshold;
        samples++; age++;
        if (crossing) {
            if (samples >= lo && samples <= hi) {
                period = samples > period ? period + (samples - period) / 4 : period - (period - samples) / 4;
                if (period < 1) period = 1;
                value = log2_q16((uint32_t)(((uint64_t)ENG_SR * ENG_ONE) / period)) - log2_q16(17146000u);
                age = 0;
            }
            samples = 0;
        }
        prev = in[i];
        pitch[i] = value;
        gate[i] = age < ENG_SR / 10u ? ENG_ONE : 0;
    }
    nd->s.pitch_tracker.prev = prev; nd->s.pitch_tracker.samples = samples; nd->s.pitch_tracker.period = period; nd->s.pitch_tracker.age = age; nd->s.pitch_tracker.pitch = value;
}

static void m_level_multiplier(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[LEVEL_MULTIPLIER_I_IN], *amount = nd->in[LEVEL_MULTIPLIER_I_AMOUNT]; sig_t *out = nd->out[LEVEL_MULTIPLIER_O_OUT];
    int32_t gain = EF(nd, LEVEL_MULTIPLIER_P_GAIN); uint32_t i;
    for (i = 0; i < n; i++) out[i] = mul16(mul16(in[i], amount[i]), gain);
}

static void m_modulator(node_t *nd, uint32_t n)
{
    const sig_t *carrier = nd->in[MODULATOR_I_CARRIER], *mod = nd->in[MODULATOR_I_MOD]; sig_t *out = nd->out[MODULATOR_O_OUT];
    int32_t depth = EF(nd, MODULATOR_P_DEPTH), offset = EF(nd, MODULATOR_P_OFFSET); uint32_t i;
    for (i = 0; i < n; i++) out[i] = mul16(carrier[i], offset + mul16(mod[i], depth));
}

static void m_envelope_follower(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[ENVELOPE_FOLLOWER_I_IN]; sig_t *out = nd->out[ENVELOPE_FOLLOWER_O_ENV];
    int32_t value = nd->s.envelope_follower.value, gain = EF(nd, ENVELOPE_FOLLOWER_P_GAIN);
    uint32_t at = (uint32_t)(((int64_t)EF(nd, ENVELOPE_FOLLOWER_P_ATTACK) * ENG_SR) >> 16), rt = (uint32_t)(((int64_t)EF(nd, ENVELOPE_FOLLOWER_P_RELEASE) * ENG_SR) >> 16), i;
    int32_t ai = at ? (int32_t)(ENG_ONE / at) : ENG_ONE, ri = rt ? (int32_t)(ENG_ONE / rt) : ENG_ONE;
    if (ai < 1) ai = 1; if (ri < 1) ri = 1;
    for (i = 0; i < n; i++) {
        int32_t x = mul16(in[i] < 0 ? -in[i] : in[i], gain); x = clampi(x, 0, ENG_ONE);
        value += mul16(x - value, x > value ? ai : ri);
        out[i] = value;
    }
    nd->s.envelope_follower.value = value;
}

static void m_mixer(node_t *nd, uint32_t n)
{
    const sig_t *a = nd->in[MIXER_I_IN1], *b = nd->in[MIXER_I_IN2], *c = nd->in[MIXER_I_IN3], *d = nd->in[MIXER_I_IN4];
    sig_t *out = nd->out[0];
    int32_t la = EF(nd, MIXER_P_L1), lb = EF(nd, MIXER_P_L2), lc = EF(nd, MIXER_P_L3), ld = EF(nd, MIXER_P_L4);
    uint32_t i;
    for (i = 0; i < n; i++)
        out[i] = mul16(a[i], la) + mul16(b[i], lb) + mul16(c[i], lc) + mul16(d[i], ld);
}

/* the delay line holds Q13 (+-4.0) in int16: half the memory of Q16 in int32, 1.2e-4 resolution */
static inline int16_t dly_pack(int32_t v)
{
    int32_t q = (v + 4) >> 3;
    return (int16_t)clampi(q, -32768, 32767);
}

#define DELAY_HALF (DELAY_LEN / 2u)

/* the note length the time knob selects while the delay is synced: its range split into DELAY_NDIV steps (also used by the LCD) */
uint32_t delay_div(int32_t time_q16)
{
    int64_t lo = DEFS[T_DELAY].pmin[DELAY_P_TIME], range = DEFS[T_DELAY].pmax[DELAY_P_TIME] - lo;
    int64_t i = (((int64_t)time_q16 - lo) * (DELAY_NDIV - 1) * 2 + range) / (range * 2);
    return (uint32_t)(i < 0 ? 0 : i > DELAY_NDIV - 1 ? DELAY_NDIV - 1 : i);
}

/* free or synced time (see modules.ts); ping-pong splits the buffer in two halves, A (input, left) and B (right), see modules.ts */
static void m_delay(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[DELAY_I_IN];
    sig_t *out = nd->out[DELAY_O_OUT], *outr = nd->out[DELAY_O_R];
    int16_t *buf = nd->s.dly.buf;
    uint32_t w = nd->s.dly.w, i, d;
    int32_t fb = EF(nd, DELAY_P_FB), mix = EF(nd, DELAY_P_MIX), dry = ENG_ONE - mix;
    int pp = EF(nd, DELAY_P_PINGPONG) >= 32768;
    int64_t smp, top = pp ? (int64_t)DELAY_HALF - 1 : (int64_t)DELAY_LEN - 1;
    if (nd->conn & (1u << DELAY_I_CLK)) {   /* tempo: the time of the last 24 clock pulses, smoothed */
        const sig_t *clk = nd->in[DELAY_I_CLK];
        for (i = 0; i < n; i++) {
            int hi = clk[i] >= 32768;
            nd->s.dly.t++;
            if (hi && !nd->s.dly.prev) {
                uint32_t k = nd->s.dly.seen % DELAY_CLK_PPQN;
                if (nd->s.dly.seen >= DELAY_CLK_PPQN) {
                    uint32_t m = nd->s.dly.t - nd->s.dly.ring[k];
                    if (m >= ENG_SR / 5u && m <= ENG_SR * 3u / 2u)
                        nd->s.dly.beat = nd->s.dly.seen == DELAY_CLK_PPQN ? m : (uint32_t)((int32_t)nd->s.dly.beat + ((int32_t)m - (int32_t)nd->s.dly.beat) / 4);
                }
                nd->s.dly.ring[k] = nd->s.dly.t;
                nd->s.dly.seen++;
            }
            nd->s.dly.prev = (uint8_t)hi;
        }
    }
    if (EF(nd, DELAY_P_SYNC) >= 32768) {
        uint32_t div = delay_div(EF(nd, DELAY_P_TIME));
        smp = ((int64_t)DELAY_DIV_NUM[div] * nd->s.dly.beat * 2 + DELAY_DIV_DEN[div]) / ((int64_t)DELAY_DIV_DEN[div] * 2);
    } else
        smp = ((int64_t)EF(nd, DELAY_P_TIME) * ENG_SR + (int64_t)500 * 65536) / (1000 * 65536);   /* round(t_ms / 1000 * sr) */
    d = (uint32_t)(smp < 1 ? 1 : smp > top ? top : smp);
    if (!pp) {
        for (i = 0; i < n; i++) {
            uint32_t rp = w >= d ? w - d : w + DELAY_LEN - d;
            int32_t r = (int32_t)buf[rp] * 8;
            buf[w] = dly_pack(in[i] + mul16(r, fb));
            if (++w == DELAY_LEN)
                w = 0;
            out[i] = mul16(in[i], dry) + mul16(r, mix);
            outr[i] = out[i];
        }
    } else {
        int16_t *bb = buf + DELAY_HALF;
        if (w >= DELAY_HALF)
            w = 0;
        for (i = 0; i < n; i++) {
            uint32_t rp = w >= d ? w - d : w + DELAY_HALF - d;
            int32_t ea = (int32_t)buf[rp] * 8, eb = (int32_t)bb[rp] * 8, dr = mul16(in[i], dry);
            bb[w] = dly_pack(mul16(ea, fb));
            buf[w] = dly_pack(in[i] + mul16(eb, fb));
            if (++w == DELAY_HALF)
                w = 0;
            out[i] = dr + mul16(ea, mix);
            outr[i] = dr + mul16(eb, mix);
        }
    }
    nd->s.dly.w = w;
}

static void m_g2_cmb(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[G2_CMB_I_IN];
    sig_t *out = nd->out[G2_CMB_O_OUT];
    int16_t *buf = nd->s.dly.buf;
    uint32_t w = nd->s.dly.w, i, d = (uint32_t)(((int64_t)EF(nd, G2_CMB_P_TIME) * ENG_SR) / (1000 * ENG_ONE));
    int32_t fb = EF(nd, G2_CMB_P_FEEDBACK), damp = EF(nd, G2_CMB_P_DAMPING), prev = 0;
    if (d < 1) d = 1; if (d >= DELAY_LEN) d = DELAY_LEN - 1;
    for (i = 0; i < n; i++) {
        uint32_t r = w >= d ? w - d : w + DELAY_LEN - d;
        int32_t delayed = ((int32_t)buf[r]) << 3;
        int32_t filtered = delayed + mul16(prev - delayed, damp);
        buf[w] = (int16_t)clampi((in[i] + mul16(filtered, fb)) >> 3, -32768, 32767);
        out[i] = delayed;
        prev = filtered;
        if (++w == DELAY_LEN) w = 0;
    }
    nd->s.dly.w = w;
}

static void m_g2_cmb_filter(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[G2_CMB_FILTER_I_IN], *pitch = nd->in[G2_CMB_FILTER_I_PITCH], *fbv = nd->in[G2_CMB_FILTER_I_FB];
    sig_t *out = nd->out[G2_CMB_FILTER_O_OUT];
    int16_t *buf = nd->s.dly.buf;
    uint32_t w = nd->s.dly.w, i; int32_t prev = 0;
    for (i = 0; i < n; i++) {
        int32_t freq = EF(nd, G2_CMB_FILTER_P_FREQ);
        int32_t shift = mul16(pitch[i], EF(nd, G2_CMB_FILTER_P_FREQM));
        if (EF(nd, G2_CMB_FILTER_P_KBT) >= 32768)
            shift += mul16(E.voice.pitch, EF(nd, G2_CMB_FILTER_P_KBT) >> 2);
        freq = clampi(freq + mul16(freq, shift), 1310720, 1048576000);
        uint32_t d = (uint32_t)(((int64_t)ENG_SR * ENG_ONE) / freq);
        d = d < 1 ? 1 : d >= DELAY_LEN ? DELAY_LEN - 1 : d;
        uint32_t r = w >= d ? w - d : w + DELAY_LEN - d;
        int32_t delayed = ((int32_t)buf[r]) << 3;
        int32_t fb = clampi(EF(nd, G2_CMB_FILTER_P_FB) + mul16(fbv[i], EF(nd, G2_CMB_FILTER_P_FBMOD)), -65536, 65536);
        int32_t x = mul16(in[i], EF(nd, G2_CMB_FILTER_P_LEV));
        int32_t absfb = fb < 0 ? -fb : fb;
        uint32_t mode = (uint32_t)(EF(nd, G2_CMB_FILTER_P_TYPE) >> 16);
        int32_t y = mode == 0 ? x - mul16(delayed, absfb) : mode == 1 ? x + mul16(delayed, absfb) : x + mul16(delayed, fb);
        buf[w] = dly_pack(x + mul16(delayed, fb));
        out[i] = y; prev = delayed;
        if (++w == DELAY_LEN) w = 0;
    }
    (void)prev;
    nd->s.dly.w = w;
}

/* ---- reverb: the same Freeverb-style network as modules.ts, in Q16 with int16 (Q13) delay memory */

static const uint16_t RV_COMB[4] = {1116, 1188, 1277, 1356};
static const uint16_t RV_AP[2] = {556, 441};

static void m_reverb(node_t *nd, uint32_t n)
{
    const sig_t *in = nd->in[REVERB_I_IN];
    sig_t *out = nd->out[0];
    int16_t *base = nd->s.rev.buf, *comb[4], *ap[2];
    int32_t fb = 45875 + mul16(EF(nd, REVERB_P_SIZE), 18350);          /* 0.70 + 0.28 size */
    int32_t d1 = mul16(EF(nd, REVERB_P_DAMP), 26214), mix = EF(nd, REVERB_P_MIX), dry = ENG_ONE - mix;
    uint32_t i, k, off = 0;
    for (k = 0; k < 4u; k++) {
        comb[k] = base + off;
        off += RV_COMB[k];
    }
    for (k = 0; k < 2u; k++) {
        ap[k] = base + off;
        off += RV_AP[k];
    }
    for (i = 0; i < n; i++) {
        int32_t x = in[i], g = x >> 4, sum = 0;                        /* the input at 1/16 */
        for (k = 0; k < 4u; k++) {
            uint32_t ix = nd->s.rev.ci[k];
            int32_t o = (int32_t)comb[k][ix] * 8;
            nd->s.rev.lp[k] = mulr(o, ENG_ONE - d1, 16) + mulr(nd->s.rev.lp[k], d1, 16);
            comb[k][ix] = dly_pack(g + mulr(nd->s.rev.lp[k], fb, 16));
            if (++ix == RV_COMB[k])
                ix = 0;
            nd->s.rev.ci[k] = (uint16_t)ix;
            sum += o;
        }
        for (k = 0; k < 2u; k++) {
            uint32_t ix = nd->s.rev.ai[k];
            int32_t bo = (int32_t)ap[k][ix] * 8, y = bo - sum;
            ap[k][ix] = dly_pack(sum + (bo >> 1));
            if (++ix == RV_AP[k])
                ix = 0;
            nd->s.rev.ai[k] = (uint16_t)ix;
            sum = y;
        }
        out[i] = mulr(x, dry, 16) + mulr(sum, mix, 16);
    }
}

/* ------------------------------------------------------------------ rendering */

/* Block-rate parameter modulation (engine.ts applyCv): the mean of p1 / p2 over the block, times the attenuverter, is
 * added (times the range) to the parameters the matrix assigns that input to; clamped when something was added. */
static void apply_cv(node_t *nd, uint32_t n)
{
    const def_t *d = &DEFS[nd->type];
    int32_t mean[2] = {0, 0};
    uint32_t j, i, s, have = 0;
    if (d->cvbase >= 0)
        for (s = 0; s < 2u; s++) {
            const sig_t *cv;
            int64_t sum = 0;
            if (!(nd->conn & (1u << (d->cvbase + s))))
                continue;
            cv = nd->in[d->cvbase + s];
            for (i = 0; i < n; i++)
                sum += cv[i];
            mean[s] = mul16((int32_t)(sum / (int64_t)n), nd->att[s]);
            have |= 1u << s;
        }
    for (j = 0; j < d->npar; j++) {
        int32_t v = nd->par[j];
        uint32_t touched = 0;
        int32_t mod = 0;
        for (s = 0; s < 2u; s++)
            if ((have >> s & 1u) && (nd->map[s] >> j & 1u)) {
                mod += mean[s];
                touched = 1;
            }
        if (!touched)
            nd->eff[j] = v;
        else if (d->plog && d->plog[j])
            nd->eff[j] = value_of(d, j, unit_of(d, j, v) + mod);            /* in octaves */
        else
            nd->eff[j] = clampi(v + mul16(mod, d->pmax[j] - d->pmin[j]), d->pmin[j], d->pmax[j]);
    }
}

static void process(node_t *nd, uint32_t n)
{
    switch (nd->type) {
    case T_FM1: m_fm1(nd, n); break;
    case T_OSC: m_osc(nd, n); break;
    case T_OSC_PHASE: m_osc_phase(nd, n); break;
    case T_OSC_SHAPE_A: m_osc_shape_a(nd, n); break;
    case T_OSC_SHAPE_B: m_osc_shape_b(nd, n); break;
    case T_OSC_DUAL: m_osc_dual(nd, n); break;
    case T_OSC_B: m_osc_b(nd, n); break;
    case T_OSC_D: m_osc_d(nd, n); break;
    case T_LFO: m_lfo(nd, n); break;
    case T_G2_LFO_A: m_lfo(nd, n); break;
    case T_G2_LFO_B: m_lfo(nd, n); break;
    case T_G2_LFO_C: m_lfo(nd, n); break;
    case T_NOISE: m_noise(nd, n); break;
    case T_METAL_NOISE: m_metal_noise(nd, n); break;
    case T_CONST: m_const(nd, n); break;
    case T_SCALE: m_scale(nd, n); break;
    case T_ADSR: m_adsr(nd, n); break;
    case T_G2_ADSR: m_adsr(nd, n); break;
    case T_ENV_MULTI: m_env_multi(nd, n); break;
    case T_G2_ENV_MULTI: m_env_multi(nd, n); break;
    case T_VCA: m_vca(nd, n); break;
    case T_FILTER: m_filter(nd, n); break;
    case T_G2_FILTER: m_g2_filter(nd, n); break;
    case T_G2_HPF: m_g2_hpf(nd, n); break;
    case T_G2_MMF: m_g2_mmf(nd, n); break;
    case T_G2_CLASSIC: m_g2_classic(nd, n); break;
    case T_LEV_AMP: m_lev_amp(nd, n); break;
    case T_LEV_ADD: m_lev_add(nd, n); break;
    case T_LEV_CONV: m_lev_conv(nd, n); break;
    case T_GATE: m_gate(nd, n); break;
    case T_LOGIC_INV: m_logic_inv(nd, n); break;
    case T_PULSE: m_pulse(nd, n); break;
    case T_CLOCK_DIVIDER: m_clock_divider(nd, n); break;
    case T_SWITCH: m_switch(nd, n); break;
    case T_SAMPLE_HOLD: m_sample_hold(nd, n); break;
    case T_QUANTIZER: m_quantizer(nd, n); break;
    case T_GLIDE: m_glide(nd, n); break;
    case T_KEY_QUANTIZER: m_key_quantizer(nd, n); break;
    case T_PARTIAL_QUANTIZER: m_partial_quantizer(nd, n); break;
    case T_RANDOM: m_random(nd, n); break;
    case T_RANDOM_CLOCKED: m_random_clocked(nd, n); break;
    case T_LOGIC_DELAY: m_logic_delay(nd, n); break;
    case T_COUNTER8: m_counter(nd, n); break;
    case T_BINARY_COUNTER: m_counter(nd, n); break;
    case T_SEQ_EVENT: m_seq_event(nd, n); break;
    case T_ZERO_CROSSING: m_zero_crossing(nd, n); break;
    case T_PITCH_TRACKER: m_pitch_tracker(nd, n); break;
    case T_LEVEL_MULTIPLIER: m_level_multiplier(nd, n); break;
    case T_MODULATOR: m_modulator(nd, n); break;
    case T_ENVELOPE_FOLLOWER: m_envelope_follower(nd, n); break;
    case T_MIXER: m_mixer(nd, n); break;
    case T_DELAY: m_delay(nd, n); break;
    case T_G2_CMB: m_g2_cmb(nd, n); break;
    case T_G2_CMB_FILTER: m_g2_cmb_filter(nd, n); break;
    case T_REVERB: m_reverb(nd, n); break;
    case T_CHIP: m_chip(nd, n); break;
    case T_TRANSPOSE: m_transpose(nd, n); break;
    case T_OVERDRIVE: m_overdrive(nd, n); break;
    default: break;                      /* output: read by eng_render */
    }
}

static void render_voice(int32_t *left, int32_t *right, uint32_t total)   /* the current voice alone, clamped */
{
    uint32_t off, i, k, s;
    for (i = 0; i < total; i++)
        left[i] = right[i] = 0;
    if (!E.loaded)
        return;
    for (off = 0; off < total; off += ENG_BLOCK) {
        uint32_t n = total - off < ENG_BLOCK ? total - off : ENG_BLOCK;
        for (k = 0; k < E.norder; k++) {
            node_t *nd = &E.node[E.order[k]];
            for (s = nd->sum0; s < (uint32_t)nd->sum0 + nd->nsum; s++) {
                const sum_t *sm = &E.sum[s];
                uint32_t q;
                for (i = 0; i < n; i++)
                    sm->dst[i] = 0;
                for (q = 0; q < sm->n; q++) {
                    const sig_t *src = E.sum_src[sm->first + q];
                    for (i = 0; i < n; i++)
                        sm->dst[i] += src[i];
                }
            }
            apply_cv(nd, n);
            process(nd, n);
        }
        for (k = 0; k < E.nout; k++) {
            const node_t *o = &E.node[E.outputs[k]];
            int32_t lvl = o->eff[OUTPUT_P_LEVEL];
            const sig_t *l = o->in[OUTPUT_I_L], *r = (o->conn & (1u << OUTPUT_I_R)) ? o->in[OUTPUT_I_R] : o->in[OUTPUT_I_L];
            for (i = 0; i < n; i++) {
                left[off + i] += mul16(l[i], lvl);
                right[off + i] += mul16(r[i], lvl);
            }
        }
    }
    for (i = 0; i < total; i++) {
        left[i] = clampi(left[i], -ENG_ONE, ENG_ONE);
        right[i] = clampi(right[i], -ENG_ONE, ENG_ONE);
    }
}

void eng_voice_select(uint32_t v)
{
    if (v < ENG_VOICES)
        eng_p = &EV[v];
}

uint32_t eng_voice(void) { return VOICE_NO; }

static volatile int32_t vgain[ENG_VOICES] = {ENG_ONE, ENG_ONE};   /* the mixer: each voice's level, Q16 (0 = muted) */

void eng_voice_gain(uint32_t v, int32_t q16)
{
    if (v < ENG_VOICES)
        vgain[v] = q16 < 0 ? 0 : q16 > ENG_ONE ? ENG_ONE : q16;
}

/* the voices of the patch, mixed: voice 1 into left / right, the others added, then clamped */
void eng_render(int32_t *left, int32_t *right, uint32_t total)
{
    eng_t *keep = eng_p;                /* the audio ISR may run in the middle of a panel call: give the pointer back */
    uint32_t v, off, i;
    int32_t tl[ENG_BLOCK], tr[ENG_BLOCK];
    eng_p = &EV[0];
    render_voice(left, right, total);
    if (vgain[0] != ENG_ONE)
        for (i = 0; i < total; i++) {
            left[i] = mul16(left[i], vgain[0]);
            right[i] = mul16(right[i], vgain[0]);
        }
    for (v = 1; v < ENG_VOICES; v++) {
        eng_p = &EV[v];
        if (!E.loaded)
            continue;
        for (off = 0; off < total; off += ENG_BLOCK) {
            uint32_t n = total - off < ENG_BLOCK ? total - off : ENG_BLOCK;
            render_voice(tl, tr, n);
            for (i = 0; i < n; i++) {
                left[off + i] = clampi(left[off + i] + mul16(tl[i], vgain[v]), -ENG_ONE, ENG_ONE);
                right[off + i] = clampi(right[off + i] + mul16(tr[i], vgain[v]), -ENG_ONE, ENG_ONE);
            }
        }
    }
    eng_p = keep;
}

void eng_set_root_v(uint32_t v, uint32_t note)      /* the scale's root note of a voice (MIDI note), the Main module's root output */
{
    int32_t k = ((int32_t)note - 60) * 32768;
    if (v < ENG_VOICES)
        EV[v].voice.root = (k >= 0 ? k + 3 : k - 3) / 6;
}

void eng_note_on_v(uint32_t v, uint32_t note, int32_t vel_q16)     /* a note on one voice, whichever the panel has selected */
{
    eng_t *keep = eng_p;
    eng_voice_select(v);
    eng_note_on(note, vel_q16);
    eng_p = keep;
}

void eng_note_off_v(uint32_t v, uint32_t note)
{
    eng_t *keep = eng_p;
    eng_voice_select(v);
    eng_note_off(note);
    eng_p = keep;
}

void eng_all_notes_off_v(uint32_t v)
{
    eng_t *keep = eng_p;
    eng_voice_select(v);
    eng_all_notes_off();
    eng_p = keep;
}
