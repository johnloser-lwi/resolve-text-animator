const { contextBridge, ipcRenderer } = require('electron/renderer');

// Every call answers { ok, value } or { ok: false, error }; call() unwraps it
// and throws the panel's own message.
const NAMES = ['info', 'layers', 'selectionIds', 'read', 'options', 'frame', 'bounds', 'move', 'place', 'length', 'remove',
    'playhead', 'playheadFrame', 'describe', 'write', 'add', 'layouts', 'layoutPreview', 'saveLayout', 'deleteLayout', 'restoreLayout', 'placeLayout', 'readLayout', 'onTop', 'reference', 'footage', 'audioClips', 'titlesFrame', 'trimStart', 'stack', 'subtitles', 'enable', 'page', 'fusionLayout', 'fusionCreate', 'openFusion', 'openEdit', 'convertToLayout', 'fusionClipId', 'fusionWatch', 'fusionPreview', 'clipFrame', 'effectLabel',
    'effects', 'saveEffect', 'deleteEffect', 'restoreEffect', 'effectPreview', 'applyEffect', 'copyEffect', 'effectToWhole',
    'nodeTypes', 'chain', 'chainEdit', 'nodeControls', 'nodeWrite', 'nodeValues', 'templateFrom', 'pickFile', 'counter', 'uncounter',
    'fonts', 'fontFile', 'placeDesign', 'spellState', 'spell', 'spellMenu'];

const api = {};
for (const n of NAMES) {
    api[n] = async (arg) => {
        const r = await ipcRenderer.invoke('ta:' + n, arg);
        if (!r || !r.ok) {
            const e = new Error(r ? r.error : 'no answer');
            if (r && r.gone) e.gone = true;
            throw e;
        }
        return r.value;
    };
}
contextBridge.exposeInMainWorld('ta', api);
// Main's word that it has Resolve on the Fusion page for a step (App.lockPage).
contextBridge.exposeInMainWorld('taEvents', {
    onPage: (fn) => ipcRenderer.on('ta:fusionPage', (_e, on) => fn(!!on)),
    // Spell check switched, or a word learnt (lib/spelling.js).
    onSpelling: (fn) => ipcRenderer.on('ta:spelling', (_e, s) => fn(s)),
});
