// Spell check for the panel. In the Inspector's text box Chromium does it as
// you type (macOS's own checker and dictionary); a right-click there gives its
// guesses, Learn Spelling, Cut/Copy/Paste and the switch. The stage -- titles
// not being edited, and the one being edited -- asks here instead: Chromium's
// check passes any word in capitals, which titles often are. Its right-click
// on a typo shows the same kind of menu. The switch covers both and is
// remembered.
//
// The stage's texts are checked whole by macOS's NSSpellChecker (through a JXA
// script), as Mail and Notes do: in its sentence a real word can still be a
// typo ("the typo si fixed").
// One dictionary for both, words learnt included. Other systems: the text box
// only.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { ipcMain, Menu } = require('electron');

const MAC = process.platform === 'darwin';

// q: { texts: [text], guess: { text, at, len } } ->
// { typos: [[[at, len], ...] for each text], guesses: [word] } -- at and len in
// UTF-16 units; the guesses for that word in its text, the likeliest first.
// macOS checks a word in capitals only now and then, so each is checked as a
// capitalised word ("ELIGABLE" as "Eligable", in its sentence), its guesses
// given back in capitals; the text keeps its length, so places still match.
const JXA = `ObjC.import("AppKit");
function run(argv) {
  const sc = $.NSSpellChecker.sharedSpellChecker, q = JSON.parse(argv[0]);
  const caps = (w) => w.length > 1 && w === w.toUpperCase() && w !== w.toLowerCase();
  const soft = (t) => t.replace(/[\\p{L}\\p{M}]+(?:['’][\\p{L}\\p{M}]+)*/gu, (w) => {
    if (!caps(w)) return w;
    const c = w[0] + w.slice(1).toLowerCase();
    return c.length === w.length ? c : w;
  });
  const typos = (q.texts || []).map((t) => {
    const s = soft(t);
    const res = sc.checkStringRangeTypesOptionsInSpellDocumentWithTagOrthographyWordCount($(s), $.NSMakeRange(0, s.length), $.NSTextCheckingTypeSpelling, $(), 0, null, null);
    const out = [];
    for (let i = 0; i < res.count; i++) { const r = res.objectAtIndex(i).range; out.push([Number(r.location), Number(r.length)]); }
    return out;
  });
  let guesses = null;
  if (q.guess) {
    const g = q.guess, s = soft(g.text), rg = $.NSMakeRange(g.at, g.len), lang = sc.language;
    const best = sc.correctionForWordRangeInStringLanguageInSpellDocumentWithTag(rg, $(s), lang, 0).js;
    guesses = ObjC.deepUnwrap(sc.guessesForWordRangeInStringLanguageInSpellDocumentWithTag(rg, $(s), lang, 0)) || [];
    if (best) guesses = [best].concat(guesses.filter((x) => x !== best));
    if (caps(g.text.substr(g.at, g.len))) guesses = guesses.map((x) => x.toUpperCase());
    guesses = guesses.filter((x, i) => guesses.indexOf(x) === i);
  }
  return JSON.stringify({ typos, guesses });
}`;

function ask(q) {
    if (!MAC) return Promise.resolve({ typos: (q.texts || []).map(() => []), guesses: [] });
    return new Promise((resolve, reject) => {
        execFile('osascript', ['-l', 'JavaScript', '-e', JXA, JSON.stringify(q)], { timeout: 10000, maxBuffer: 4 << 20 }, (err, out) => {
            if (err) { reject(err); return; }
            try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
        });
    });
}

function attach(win, { log, DATA_DIR }) {
    const file = path.join(DATA_DIR, 'spelling.json');
    const wc = win.webContents, ses = wc.session;
    const known = new Map();   // text -> its typos, [[at, len]]
    let on = true;
    try { on = JSON.parse(fs.readFileSync(file, 'utf8')).on !== false; } catch {}
    ses.setSpellCheckerEnabled(on);

    const tell = (learnt) => { if (!win.isDestroyed()) wc.send('ta:spelling', { on: ses.isSpellCheckerEnabled(), learnt: !!learnt }); };
    const setOn = (v) => {
        ses.setSpellCheckerEnabled(v);
        try { fs.writeFileSync(file, JSON.stringify({ on: v })); } catch {}
        tell(false);
    };
    const learn = (word) => {
        ses.addWordToSpellCheckerDictionary(word);
        known.clear();
        tell(true);
    };
    const toggle = () => ({ label: 'Check Spelling', type: 'checkbox', checked: ses.isSpellCheckerEnabled(), click: (m) => setOn(m.checked) });

    // Answers as preload.js expects: { ok, value } or { ok: false, error }.
    const answer = (name, fn) => ipcMain.handle('ta:' + name, async (_e, arg) => {
        try { return { ok: true, value: await fn(arg || {}) }; } catch (e) { log(name, String(e && e.message || e)); return { ok: false, error: String(e && e.message || e) }; }
    });
    answer('spellState', () => ({ on: ses.isSpellCheckerEnabled(), here: MAC }));
    // texts -> the typos in each: [[at, len]] in UTF-16 units.
    answer('spell', async ({ texts }) => {
        const want = [...new Set(texts || [])].filter((t) => !known.has(t));
        if (want.length) {
            if (known.size > 500) known.clear();   // typing makes a new text at each pause
            const { typos } = await ask({ texts: want });
            want.forEach((t, i) => known.set(t, typos[i] || []));
        }
        return (texts || []).map((t) => known.get(t) || []);
    });
    // The menu for a typo, `word` at [at, at + len) of `text`: { replace: guess }
    // or { learnt: true }, or null.
    answer('spellMenu', async ({ text, at, len, word }) => {
        const { guesses } = await ask({ guess: { text, at, len } });
        return new Promise((resolve) => {
            // A pick answers at once; closing without one, a moment after (the
            // item's click may come after the menu's close).
            const items = (guesses || []).slice(0, 6).map((g) => ({ label: g, click: () => resolve({ replace: g }) }));
            if (!items.length) items.push({ label: 'No Guesses Found', enabled: false });
            items.push({ type: 'separator' },
                { label: 'Learn Spelling', click: () => { learn(word); resolve({ learnt: true }); } },
                { type: 'separator' }, toggle());
            Menu.buildFromTemplate(items).popup({ window: win, callback: () => setTimeout(() => resolve(null), 500) });
        });
    });

    // The text boxes' own menu.
    wc.on('context-menu', (_e, p) => {
        const items = [];
        if (p.isEditable) {
            if (p.misspelledWord) {
                const guesses = (p.dictionarySuggestions || []).slice(0, 6);
                for (const g of guesses) items.push({ label: g, click: () => wc.replaceMisspelling(g) });
                if (!guesses.length) items.push({ label: 'No Guesses Found', enabled: false });
                items.push({ type: 'separator' },
                    { label: 'Learn Spelling', click: () => learn(p.misspelledWord) },
                    { type: 'separator' });
            }
            const f = p.editFlags || {};
            items.push({ role: 'cut', enabled: !!f.canCut }, { role: 'copy', enabled: !!f.canCopy },
                { role: 'paste', enabled: !!f.canPaste }, { role: 'selectAll' },
                { type: 'separator' }, toggle());
        } else if (p.selectionText) {
            items.push({ role: 'copy' });
        }
        if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
    });
}

module.exports = { attach };
