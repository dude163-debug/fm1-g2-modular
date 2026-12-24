// SPDX-License-Identifier: GPL-3.0-only
import { AudioHost } from './audio';
import type { HostMsg } from './worklet';
import { DeviceLink } from './device';
import { Editor } from './editor';
import { buildBankTab } from './bank';
import { buildFlashTab } from './flasher';
import { buildConverterTab } from './converter';
import { buildSimTab } from './simulator';
import { attachKeyboard, attachMidi } from './input';
import { DEFS } from './modules';
import { emptyPatch, initPatch, validatePatch, type Patch } from './patch';
import { PRESETS } from './presets';
import initJson from './init-patch.json';
import init3Json from './init-3osc.json';
import stutterJson from './stutter-keys.json';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const STORE = 'modular-1.patch';

function loadSaved(): Patch | null {
  try {
    const s = localStorage.getItem(STORE);
    return s ? validatePatch(JSON.parse(s), DEFS) : null;
  } catch {
    return null;
  }
}

function save(p: Patch): void {
  try {
    localStorage.setItem(STORE, JSON.stringify(p));
  } catch {
    /* private mode or storage blocked: the patch just isn't remembered */
  }
}

const host = new AudioHost();
const status = $('audio-status');
host.onError = (m) => (status.textContent = `engine: ${m}`);

let currentTab = 'patch';
let saveTimer = 0;
const queueSave = (p: Patch): void => {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => save(p), 300);
};

const device = new DeviceLink();
const live = (): boolean => device.connected && $<HTMLInputElement>('dev-live').checked;
let uploadTimer = 0;
let uploading = false;
let dirty = false;
let flashAllowed = true;
const devStatus = (s: string): void => {
  $('dev-status').textContent = s;
};
function updateBudget(p: Patch): void {
  const moduleLimit = 32, cableLimit = 128, bufferLimit = 2;
  const buffers = p.modules.filter((m) => ['delay', 'g2-cmb', 'g2-cmb-filter'].includes(m.type)).length;
  const reverbs = p.modules.filter((m) => m.type === 'reverb').length;
  const over = p.modules.length > moduleLimit || p.cables.length > cableLimit || buffers > bufferLimit || reverbs > 1;
  const warn = p.modules.length >= moduleLimit - 2 || p.cables.length >= cableLimit - 16 || buffers >= bufferLimit || reverbs >= 1;
  const unknown = p.modules.filter((m) => !DEFS[m.type]);
  const approximations = p.modules.filter((m) => ['g2-filter', 'g2-hpf', 'g2-mmf', 'g2-classic', 'g2-cmb-filter', 'osc-shape-a', 'osc-shape-b', 'osc-phase', 'osc-b', 'osc-d', 'osc-dual', 'env-multi', 'metal-noise', 'overdrive'].includes(m.type));
  flashAllowed = !over && unknown.length === 0;
  const el = $('fm1-budget');
  el.className = `budget ${over ? 'over' : warn ? 'warn' : 'safe'}`;
  el.textContent = `FM-1: ${p.modules.length}/${moduleLimit} modules · ${p.cables.length}/${cableLimit} cables · ${buffers}/${bufferLimit} delay/comb · ${reverbs}/1 reverb${over ? ' · OVER BUDGET' : ''}`;
  const diag = $('fm1-diagnostics');
  const state = over || unknown.length ? 'over' : approximations.length || warn ? 'warn' : 'safe';
  diag.className = `diagnostics ${state}`;
  diag.textContent = unknown.length ? `${unknown.length} unsupported module${unknown.length === 1 ? '' : 's'} — cannot flash` : approximations.length ? `${approximations.length} G2 approximation${approximations.length === 1 ? '' : 's'} · review before flash` : 'FM-1 compatible';
  diag.title = unknown.length ? `Unsupported: ${unknown.map((m) => m.type).join(', ')}` : approximations.length ? 'These modules use FM-1-safe approximations of G2 behavior.' : 'All modules have a firmware implementation.';
}
device.onStatus = devStatus;
/** upload the current patch; changes made meanwhile cause one more upload */
async function sendPatch(): Promise<void> {
  if (!flashAllowed) {
    devStatus('patch exceeds FM-1 limits; reduce modules, cables, or delay/comb buffers first');
    return;
  }
  if (uploading) {
    dirty = true;
    return;
  }
  uploading = true;
  try {
    do {
      dirty = false;
      devStatus('sending patch…');
      await device.upload(editor.patch);
      devStatus('patch on the FM-1');
    } while (dirty);
  } catch (e) {
    devStatus(`${(e as Error).message}`);
  } finally {
    uploading = false;
  }
}
const queueUpload = (): void => {
  clearTimeout(uploadTimer);
  uploadTimer = window.setTimeout(() => void sendPatch(), 150);
};
/** notes go to the browser engine and, with Live on, to the FM-1 */
const sink = {
  send(msg: HostMsg): void {
    host.send(msg);
    if (live()) device.note(msg as { t: string; note?: number; vel?: number });
  },
};

const editor = new Editor($('canvas'), loadSaved() ?? PRESETS['Bright Saw'](), {
  onStructure(p) {
    host.setPatch(p);
    updateBudget(p);
    queueSave(p);
    if (live()) queueUpload();
  },
  onAtt(id, index, value) {
    host.send({ t: 'att', id, index, value });
    queueSave(editor.patch);
    if (live() && !uploading) device.att(editor.patch, id, index, value);
    else if (live()) dirty = true;
  },
  onParam(id, name, value) {
    host.send({ t: 'param', id, name, value });
    queueSave(editor.patch);
    if (live() && !uploading) device.param(editor.patch, id, name, value);
    else if (live()) dirty = true;
  },
  onError(msg) {
    status.textContent = msg;
  },
});
host.setPatch(editor.patch);
updateBudget(editor.patch);

// toolbar
const presetSel = $<HTMLSelectElement>('preset');
presetSel.append(new Option('Load patch…', ''), ...Object.keys(PRESETS).map((n) => new Option(n, n)), new Option('INIT patch', '__init'), new Option('INIT 3-osc', '__init3'), new Option('Stutter keys (draft)', '__stutter'), new Option('Empty patch', '__empty'));
presetSel.onchange = () => {
  const v = presetSel.value;
  if (v) editor.setPatch(v === '__empty' ? emptyPatch() : v === '__init' ? initPatch(initJson, DEFS) : v === '__init3' ? initPatch(init3Json, DEFS) : v === '__stutter' ? initPatch(stutterJson, DEFS) : PRESETS[v]());
  presetSel.value = '';
  $<HTMLInputElement>('patch-name').value = editor.patch.name;
};
const nameInput = $<HTMLInputElement>('patch-name');
nameInput.value = editor.patch.name;
nameInput.oninput = () => {
  editor.patch.name = nameInput.value;
  queueSave(editor.patch);
};
const typeSel = $<HTMLSelectElement>('add-type');
typeSel.append(...Object.values(DEFS).map((d) => new Option(d.label, d.type)));
$('add-btn').onclick = () => editor.add(typeSel.value);
$('layout-btn').onclick = () => editor.autoLayout();
$('panic-btn').onclick = () => sink.send({ t: 'panic' });

window.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement | null;
  const typing = target?.tagName === 'INPUT' || target?.tagName === 'SELECT' || target?.isContentEditable;
  if (e.code === 'Space' && !typing && !e.repeat) {
    e.preventDefault();
    editor.autoLayout();
  }
});

// FM-1 link
$('dev-btn').onclick = async () => {
  try {
    const info = await device.connect();
    devStatus(`FM-1 connected (protocol ${info.version}, up to ${info.maxModules} modules, flash ${info.flashOk ? 'ok' : 'not available'})`);
    for (const id of ['dev-live', 'dev-send', 'dev-store']) $<HTMLInputElement>(id).disabled = false;
    $('dev-btn').textContent = 'Reconnect';
  } catch (e) {
    devStatus((e as Error).message);
  }
};
$('dev-send').onclick = () => void sendPatch();
$('dev-live').onchange = () => {
  if ($<HTMLInputElement>('dev-live').checked) void sendPatch();
};
$('dev-store').onclick = async () => {
  try {
    await sendPatch();
    await device.store();
    devStatus('stored: the FM-1 starts with this patch');
  } catch (e) {
    devStatus((e as Error).message);
  }
};

$('save-btn').onclick = () => {
  const blob = new Blob([JSON.stringify(editor.patch, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${editor.patch.name.replace(/[^\w.-]+/g, '_') || 'patch'}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
};
$<HTMLInputElement>('load-file').onchange = async (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (!f) return;
  try {
    editor.setPatch(validatePatch(JSON.parse(await f.text()), DEFS));
    nameInput.value = editor.patch.name;
  } catch (err) {
    status.textContent = `load failed: ${(err as Error).message}`;
  }
};

// audio + input
$('audio-btn').onclick = async () => {
  try {
    await host.start();
    status.textContent = 'audio running';
    $('audio-btn').textContent = 'Audio on';
    drawScope();
  } catch (e) {
    status.textContent = `audio failed: ${e}`;
  }
};

function drawScope(): void {
  const canvas = $<HTMLCanvasElement>('scope-display');
  const ctx = canvas.getContext('2d');
  const analyser = host.getAnalyser();
  if (!ctx || !analyser) return;
  const data = new Uint8Array(analyser.fftSize);
  const frame = () => {
    if (!host.running) return;
    analyser.getByteTimeDomainData(data);
    ctx.fillStyle = '#111'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#333'; ctx.beginPath(); ctx.moveTo(0, canvas.height / 2); ctx.lineTo(canvas.width, canvas.height / 2); ctx.stroke();
    ctx.strokeStyle = '#56d6c9'; ctx.beginPath();
    for (let i = 0; i < data.length; i++) {
      const x = i * canvas.width / data.length, y = data[i] * canvas.height / 256;
      if (!i) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke(); requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
attachKeyboard(sink, () => currentTab === 'patch');
// Web MIDI is only asked for on request: while a page holds MIDI access, Chromium's ALSA backend tracks every MIDI port on the
// system and aborts the whole browser (SIGILL in midi::MidiManager::SetInputPortState) when the ports change, for example when
// the FM-1 re-enumerates after a reset or a firmware update.
$('midi-btn').onclick = () => {
  $('midi-btn').setAttribute('disabled', '');
  void attachMidi(sink, (s) => {
    if (!host.running) status.textContent = s;
  });
};
$('dev-release').onclick = () => {
  save(editor.patch); // the patch is remembered; reloading the page is what drops the MIDI access
  location.reload();
};

// tabs
buildBankTab($('tab-presets'), device, () => editor.patch, (msg) => {
  devStatus(msg);
  for (const id of ['dev-live', 'dev-send', 'dev-store']) $<HTMLInputElement>(id).disabled = false;
});
const showSim = buildSimTab($('tab-sim'), () => editor.patch);
buildFlashTab($('tab-flash'));
buildConverterTab($('tab-converter'), editor);
$('tab-about').innerHTML = `
  <div class="card"><h2>Modular-1</h2>
  <p>A patchable modular synth for the M-VAVE FM-1, with a browser editor. The module engine runs in your browser here and on the FM-1 itself.</p>
  <p class="muted">GPL-3.0-only. The flasher, loader and hardware layer are derived from <a href="https://github.com/hugelton/Felucca">Felucca</a> by Leo Kuroshita / Hügelton Instruments. Not affiliated with M-VAVE or Clavia.</p></div>`;
for (const b of document.querySelectorAll<HTMLButtonElement>('#tabs button')) {
  b.onclick = () => {
    currentTab = b.dataset.tab!;
    for (const x of document.querySelectorAll<HTMLButtonElement>('#tabs button')) x.setAttribute('aria-selected', String(x === b));
    for (const t of document.querySelectorAll<HTMLElement>('.tab')) t.hidden = t.id !== `tab-${currentTab}`;
    if (currentTab === 'patch') editor.drawCables();
    if (currentTab === 'sim') showSim();
  };
}

// open the tab named in the address (#presets, #sim, #flash, #about)
document.querySelector<HTMLButtonElement>(`#tabs button[data-tab="${location.hash.slice(1)}"]`)?.click();
