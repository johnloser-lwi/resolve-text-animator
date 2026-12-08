// Spell check on the stage: the typos in titles that are not being edited,
// underlined where they sit at rest, and in the one being edited, in its box;
// a right-click on one for macOS's guesses or Learn Spelling. Each text is
// checked whole in the main process (lib/spelling.js), so a real word that is
// wrong in its sentence counts too ("the typo si fixed"), against the same
// dictionary as the text boxes; answers are remembered here, and the switch in
// either menu turns both off. Counters are left alone.
/* global App, Stage, TA_ENGINE, Counter */
const Spell = {
    on: true,
    here: false,          // the main process can check (macOS)
    found: new Map(),     // text -> its typos, [{ a, b, as, at, len }]: a..b in code points, at/len in UTF-16
    asking: new Set(),
    timer: null,
    hits: [],             // the underlines drawn last: { l, w, x1, x2, y1, y2 } as frame fractions
    answered: new Set(),  // called when texts have been checked, or the dictionary changed

    async init() {
        try { const s = await window.ta.spellState(); this.on = s.on; this.here = s.here; } catch { this.here = false; }
        window.taEvents.onSpelling((s) => {
            this.on = s.on;
            if (s.learnt) this.found.clear();
            Stage.draw();
            for (const fn of this.answered) fn();
        });
        Stage.draw();
    },

    // A text's typos as far as known: [] until it has been checked (asked now,
    // and the stage drawn again with the answer).
    of(text) {
        if (!this.on || !this.here || !text) return [];
        const t = this.found.get(text);
        if (t) return t;
        this.ask(text);
        return [];
    },

    // The typos of a layer's text, as far as known.
    typos(l) { return Counter.of(l) ? [] : this.of(String(l.values.textString || '')); },

    ask(text) {
        this.asking.add(text);
        if (this.timer) return;
        this.timer = setTimeout(async () => {
            const texts = [...this.asking];
            this.asking.clear();
            this.timer = null;
            let typos;
            try { typos = await window.ta.spell({ texts }); } catch { return; }
            if (this.found.size > 500) this.found.clear();   // typing makes a new text at each pause
            texts.forEach((t, i) => this.found.set(t, (typos[i] || []).map(([at, len]) => {
                const a = Array.from(t.slice(0, at)).length, as = t.substr(at, len);
                return { a, b: a + Array.from(as).length, as, at, len };
            })));
            Stage.draw();
            for (const fn of this.answered) fn();
        }, 120);
    },

    // The menu for typo w of text, then fix(guess) with the one picked.
    menuFor(text, w, fix) {
        window.ta.spellMenu({ text, at: w.at, len: w.len, word: w.as }).then((r) => { if (r && r.replace) fix(r.replace); }).catch(() => {});
    },

    // Typos in a text being edited (the stage's box, ed): the same check as the
    // stage's -- the browser's own passes any word in capitals.
    // Underlined by a CSS highlight over the text, the text itself untouched,
    // and given the same right-click menu. replace(range, text): puts text in
    // place of that DOM range, as typed. Answers { update, stop }.
    watch(ed, replace) {
        let timer = null, typos = [];
        // A word's place in the box, as a DOM range.
        const rangeOf = (w) => {
            const a = where(w.a, true), b = where(w.b, false);
            if (!a || !b) return null;
            const rg = new Range();
            rg.setStart(a[0], a[1]);
            rg.setEnd(b[0], b[1]);
            return rg;
        };
        // Code point n of the box's text as a DOM position: at a node's end, or
        // (start) at the next one's start, so a word's range begins on it.
        const where = (n, start) => {
            const tw = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
            let node, seen = 0;
            while ((node = tw.nextNode())) {
                const cps = Array.from(node.data);
                if (start ? n < seen + cps.length : n <= seen + cps.length) return [node, cps.slice(0, n - seen).join('').length];
                seen += cps.length;
            }
            return null;
        };
        const update = () => {
            timer = null;
            typos = this.of(ed.textContent);
            const ranges = typos.map(rangeOf).filter(Boolean);
            if (ranges.length) CSS.highlights.set('ta-typo', new Highlight(...ranges));
            else CSS.highlights.delete('ta-typo');
        };
        const soon = () => { if (!timer) timer = setTimeout(update, 150); };
        const menu = (e) => {
            const at = document.caretRangeFromPoint(e.clientX, e.clientY);
            if (!at || !ed.contains(at.startContainer)) return;
            const rg = document.createRange();
            rg.selectNodeContents(ed);
            rg.setEnd(at.startContainer, at.startOffset);
            const n = Array.from(rg.toString()).length;
            const w = typos.find((t) => n >= t.a && n <= t.b);
            if (!w) return;   // the usual menu: Cut, Copy, Paste
            e.preventDefault();
            const text = ed.textContent;
            this.menuFor(text, w, (g) => {
                if (!ed.isConnected || ed.textContent !== text) return;   // typed in meanwhile
                const rg = rangeOf(w);
                if (rg) replace(rg, g);
            });
        };
        ed.addEventListener('input', soon);
        ed.addEventListener('contextmenu', menu);
        this.answered.add(update);
        update();
        return {
            update,
            stop: () => {
                clearTimeout(timer);
                this.answered.delete(update);
                ed.removeEventListener('input', soon);
                ed.removeEventListener('contextmenu', menu);
                CSS.highlights.delete('ta-typo');
            },
        };
    },

    // Underlines for a layer's typos: [{ w, x1, x2, y, em }], one a word a line,
    // as frame fractions (y the baseline).
    marks(l) {
        const typos = this.typos(l);
        if (!typos.length || !TA_ENGINE.ready || !App.info) return [];
        const d = Stage.engineDims(960);
        const at = new Map();
        for (const c of TA_ENGINE.chars(l, d.w, d.h)) at.set(c.i, c);
        const out = [];
        for (const w of typos) {
            let run = null;
            for (let i = w.a; i < w.b; i++) {
                const c = at.get(i);
                if (!c) continue;
                if (run && Math.abs(c.y - run.y) < 1e-4) { run.x1 = Math.min(run.x1, c.x1); run.x2 = Math.max(run.x2, c.x2); run.em = Math.max(run.em, c.em); continue; }
                run = { w, x1: c.x1, x2: c.x2, y: c.y, em: c.em };
                out.push(run);
            }
        }
        return out;
    },

    // Draws them: a red wavy line under each word. X, Y: fractions to the
    // canvas; h: the frame's height on it.
    draw(c, X, Y, h) {
        this.hits = [];
        if (!this.on || !this.here || Stage.playing || Stage.drag) return;
        const editing = Stage.editor && Stage.editor.key;
        c.save();
        c.strokeStyle = '#ff3b30';
        c.lineWidth = 1.5;
        c.setLineDash([]);
        for (const l of App.layers) {
            if (l.off || l.key === editing) continue;
            for (const m of this.marks(l)) {
                const x1 = X(m.x1), x2 = X(m.x2), y = Y(m.y) + Math.max(2, m.em * h * 0.14);
                c.beginPath();
                for (let x = x1, k = 0; x <= x2; x += 2, k++) {
                    const yy = y + (k % 2 ? 1.5 : -1.5);
                    if (k) c.lineTo(x, yy); else c.moveTo(x, yy);
                }
                c.stroke();
                this.hits.push({ l, w: m.w, x1: m.x1, x2: m.x2, y1: m.y - m.em * 0.8, y2: m.y + m.em * 0.3 });
            }
        }
        c.restore();
    },

    // The typo under p (frame fractions), the topmost track's.
    at(p) {
        let best = null;
        for (const h of this.hits) {
            if (p.x < h.x1 || p.x > h.x2 || p.y < h.y1 || p.y > h.y2) continue;
            if (!best || h.l.track > best.l.track) best = h;
        }
        return best;
    },

    // A right-click on the stage: on a typo, its menu. True if it was one.
    menu(p) {
        const h = this.at(p);
        if (!h) return false;
        const { l, w } = h, text = String(l.values.textString || '');
        this.menuFor(text, w, (g) => {
            const now = String((App.layer(l.key) || l).values.textString || '');
            if (now !== text) return;   // the text changed meanwhile
            App.edit({ textString: now.slice(0, w.at) + g + now.slice(w.at + w.len) }, { keys: [l.key], label: 'Fix spelling' });
        });
        return true;
    },
};
