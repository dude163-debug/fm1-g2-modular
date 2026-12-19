// SPDX-License-Identifier: GPL-3.0-only
import type { Editor } from './editor';
import { DEFS } from './modules';
import { validatePatch, type Patch } from './patch';

type Pyodide = {
  FS: { mkdirTree(path: string): void; writeFile(path: string, data: string | Uint8Array): void };
  runPythonAsync(code: string): Promise<unknown>;
};

let pyodidePromise: Promise<Pyodide> | null = null;

async function loadPch2Parser(): Promise<Pyodide> {
  if (!pyodidePromise) {
    pyodidePromise = new Promise<Pyodide>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/pyodide/v0.27.2/full/pyodide.js';
      script.onload = async () => {
        try {
          const load = (window as unknown as { loadPyodide: (o: { indexURL: string }) => Promise<Pyodide> }).loadPyodide;
          const py = await load({ indexURL: 'https://cdn.jsdelivr.net/pyodide/v0.27.2/full/' });
          py.FS.mkdirTree('/g2ools');
          const files = await (await fetch('./g2ools/files.json')).json() as string[];
          for (const name of files) {
            const response = await fetch(`./g2ools/${name}`);
            py.FS.mkdirTree(`/g2ools/${name.split('/').slice(0, -1).join('/')}`);
            py.FS.writeFile(`/g2ools/${name}`, new Uint8Array(await response.arrayBuffer()));
          }
          for (const name of ['pch2_to_modular1.py', 'bridge.py']) {
            const response = await fetch(`./g2ools/${name}`);
            py.FS.writeFile(`/g2ools/${name}`, new Uint8Array(await response.arrayBuffer()));
          }
          await py.runPythonAsync("import sys; sys.path.insert(0, '/g2ools'); import bridge");
          resolve(py);
        } catch (error) { reject(error); }
      };
      script.onerror = () => reject(new Error('Pyodide could not be loaded; check the network connection.'));
      document.head.append(script);
    });
  }
  return pyodidePromise;
}

type LoadedPatch = { patch: Patch; removedCables: string[] };

function validateWithSalvage(raw: unknown): LoadedPatch {
  let candidate = structuredClone(raw) as { cables?: unknown[] };
  const removedCables: string[] = [];
  while (true) {
    try {
      return { patch: validatePatch(candidate, DEFS), removedCables };
    } catch (error) {
      const cables = candidate.cables;
      if (!Array.isArray(cables)) throw error;
      let repaired = false;
      for (let i = 0; i < cables.length; i++) {
        const test = structuredClone(candidate) as { cables: unknown[] };
        test.cables.splice(i, 1);
        try {
          validatePatch(test, DEFS);
          removedCables.push(String((error as Error).message));
          candidate = test;
          repaired = true;
          break;
        } catch { /* try removing the next cable */ }
      }
      if (!repaired) throw error;
    }
  }
}

async function convertPch2(file: File): Promise<LoadedPatch> {
  const py = await loadPch2Parser();
  py.FS.writeFile('/tmp/input.pch2', new Uint8Array(await file.arrayBuffer()));
  const result = await py.runPythonAsync("bridge.convert_file('/tmp/input.pch2', '" + file.name.replace(/'/g, "\\'") + "')");
  return validateWithSalvage(JSON.parse(String(result)));
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
};

function download(name: string, patch: Patch): void {
  const blob = new Blob([JSON.stringify(patch, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name.replace(/[^\w.-]+/g, '_') || 'patch'}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** In-editor batch import/export utility. PCH2 rows are reserved for the browser parser adapter. */
export function buildConverterTab(root: HTMLElement, editor: Editor): void {
  root.innerHTML = `
    <div class="card">
      <h2>Patch converter</h2>
      <p>Select multiple Modular-1 JSON patches to validate and prepare them for testing. Converted patches can be opened directly in the editor or downloaded individually.</p>
      <p class="muted">PCH2 conversion runs in-browser using the same mapping as <code>tools/g2/pch2_to_modular1.py</code>. The first load downloads the parser runtime.</p>
      <label class="btn">Select .pch2 or .json files<input id="converter-files" type="file" accept=".pch2,.json,application/json" multiple hidden /></label>
      <button id="converter-clear">Clear results</button>
      <div id="converter-results" class="converter-results" aria-live="polite"></div>
    </div>`;
  const input = root.querySelector<HTMLInputElement>('#converter-files')!;
  const results = root.querySelector<HTMLElement>('#converter-results')!;
  root.querySelector<HTMLButtonElement>('#converter-clear')!.onclick = () => { results.replaceChildren(); input.value = ''; };

  input.onchange = async () => {
    const files = [...(input.files ?? [])];
    input.value = '';
    for (const file of files) {
      const row = el('div');
      row.className = 'converter-row';
      const title = el('strong', file.name);
      const message = el('span', ' reading…');
      row.append(title, message);
      results.append(row);
      try {
        const loaded = file.name.toLowerCase().endsWith('.pch2')
          ? await convertPch2(file)
          : validateWithSalvage(JSON.parse(await file.text()));
        const patch = loaded.patch;
        message.textContent = ` ${patch.modules.length} modules, ${patch.cables.length} cables`;
        if (loaded.removedCables.length) {
          message.textContent += ` (${loaded.removedCables.length} invalid cable${loaded.removedCables.length === 1 ? '' : 's'} removed; repair in editor)`;
          row.classList.add('warning');
        }
        const open = el('button', 'Open in editor');
        const save = el('button', 'Download JSON');
        open.onclick = () => editor.setPatch(patch);
        save.onclick = () => download(patch.name || file.name.replace(/\.json$/i, ''), patch);
        row.append(open, save);
        row.classList.add('ok');
      } catch (error) {
        message.textContent = ` failed: ${(error as Error).message}`;
        row.classList.add('error');
      }
    }
  };
}
