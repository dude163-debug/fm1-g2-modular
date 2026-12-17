// SPDX-License-Identifier: GPL-3.0-only
import type { Editor } from './editor';
import { DEFS } from './modules';
import { validatePatch, type Patch } from './patch';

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
      <p class="muted">PCH2 support will use the same mapping as <code>tools/g2/pch2_to_modular1.py</code>; the browser adapter is being added separately.</p>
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
      if (file.name.toLowerCase().endsWith('.pch2')) {
        message.textContent = ' PCH2 browser parser not bundled yet; use the Python converter for this file.';
        row.classList.add('warn');
        continue;
      }
      try {
        const patch = validatePatch(JSON.parse(await file.text()), DEFS);
        message.textContent = ` ${patch.modules.length} modules, ${patch.cables.length} cables`;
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
