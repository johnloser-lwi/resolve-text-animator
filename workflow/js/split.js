// Split: one title into a title per character, word, line (the rows as drawn,
// wrapping included) or paragraph (the line breaks), each piece left exactly
// where it was.
//
// The panel cannot see where the plugin draws a piece, so it measures: on a
// scratch copy of the title, with animation, outline, shadow, box and bullet
// marks off and every character but the piece made transparent (per-character
// colour, alpha 0: the layout is untouched), it renders the clip alone and
// takes the box of what shows. Each new title is measured the same way with
// only its own text, and moved by the difference; then its own look comes
// back. The original is turned off, not deleted.
/* global App, TA_STYLES */
const Split = {
    NAMES: { char: 'character', word: 'word', line: 'line', para: 'paragraph' },

    // What is off while measuring: anything drawn besides the letters.
    QUIET: { enableIn: 0, enableOut: 0, textOutline: 0, textShadow: 0, textBackground: 0, textBulletOwnColor: 1, textBulletColorAlpha: 0,
        textColorRed: 1, textColorGreen: 1, textColorBlue: 1, textColorAlpha: 1 },

    // Inclusive code point ranges [a, b] of the pieces of cps (an array of
    // code points). Line mode starts from words; rows come from measuring.
    ranges(cps, mode) {
        if (mode === 'char') return cps.map((c, i) => [i, i]).filter(([i]) => !/\s/.test(cps[i]));
        const sep = mode === 'para' ? (c) => c === '\n' : (c) => /\s/.test(c);
        const out = [];
        let a = -1;
        for (let i = 0; i <= cps.length; i++) {
            const at = i === cps.length || sep(cps[i]);
            if (!at && a < 0) a = i;
            if (at && a >= 0) { out.push([a, i - 1]); a = -1; }
        }
        // A paragraph without the spaces around it.
        return out.map(([x, y]) => { while (x <= y && /\s/.test(cps[x])) x++; while (y >= x && /\s/.test(cps[y])) y--; return [x, y]; })
            .filter(([x, y]) => x <= y);
    },

    // Per-character styling with only [a, b] showing, in white.
    showOnly(per, a, b) {
        const out = per.map((f) => (f ? Object.assign({}, f) : null));
        for (let p = 0; p < out.length; p++) TA_STYLES.apply(out, p, p, { color: p >= a && p <= b ? '1 1 1 1' : '0 0 0 0' });
        return TA_STYLES.serialise(out);
    },

    async box(uid, frame) {
        const b = await App.call('bounds', { uid, frame, size: 1920 });
        if (!b) throw new Error('Nothing showed when measuring; is the title on screen at ' + App.tc(frame) + '?');
        return b;
    },

    // Bullets for a piece: the piece a paragraph starts with (the paragraph,
    // its first row, word or character) carries its bullet and number;
    // anything else has none.
    bulletsFor(v, cps, a) {
        if (!v.textBullets) return {};
        const before = cps.slice(0, a);
        const p = before.filter((c) => c === '\n').length;
        // A piece that carries on a paragraph has no bullet of its own.
        if (!before.slice(before.lastIndexOf('\n') + 1).every((c) => /\s/.test(c))) return { textBullets: 0 };
        const paras = cps.join('').split('\n');
        const inked = paras.map((t) => /\S/.test(t));
        const first = inked.indexOf(true);
        if (v.textBulletSkipFirst && p === first) return { textBullets: 0 };
        let number = Number(v.textBulletStart) || 0;
        for (let q = 0; q < p; q++) if (inked[q] && !(v.textBulletSkipFirst && q === first)) number++;
        return { textBulletSkipFirst: 0, textBulletStart: number };
    },

    async run(mode) {
        const sel = App.selectedLayers();
        if (sel.length !== 1) { App.status('Select one title to split', true); return; }
        const l = sel[0];
        const v = l.values;
        if (!v.textEnable) { App.status('Split works on the plugin\'s own text, and this title draws an image', true); return; }
        if (v.counter) { App.status('That title counts: Remove its counter before splitting it', true); return; }
        const text = String(v.textString || '');
        const cps = Array.from(text);
        let ranges = this.ranges(cps, mode === 'line' ? 'word' : mode);
        if (ranges.length < 2 && mode !== 'line') { App.status('There is only one ' + this.NAMES[mode] + ' to split', true); return; }
        if (ranges.length > 40) {
            const ok = await App.dialog('Split into ' + ranges.length + ' titles, each on its own track?', { kind: 'list', items: ['Split'], value: 'Split' });
            if (!ok) return;
        }
        const per = TA_STYLES.parse(v.textStyles || '', cps.length);
        const frame = l.start + Math.floor((l.end - l.start) / 2);
        const len = l.end - l.start;
        const base = App.copyValues(l);
        const made = [], pieces = [];
        let scratch = null, lost = null;
        try {
            // Where each piece is in the original.
            App.status('Measuring the ' + this.NAMES[mode === 'line' ? 'word' : mode] + 's…');
            // A layout's layer splits within its own layout.
            const into = l.fusion ? { clip: l.clip, group: l.group } : {};
            scratch = await App.call('add', { ...into, start: l.start, length: len, fromTrack: l.track + 1,
                values: Object.assign({}, base, this.QUIET, { textStyles: this.showOnly(per, ranges[0][0], ranges[0][1]) }) });
            const boxes = [];
            for (const [i, [a, b]] of ranges.entries()) {
                App.status('Measuring ' + (i + 1) + ' of ' + ranges.length + '…');
                if (i) await App.call('write', { keys: [scratch.key], values: { textStyles: this.showOnly(per, a, b) }, label: 'Text Animator Layout: measure' });
                boxes.push(await this.box(scratch.uid, frame));
            }
            await App.call('remove', { uids: [scratch.uid] });
            scratch = null;
            if (mode === 'line') {
                // Words that sit side by side in one paragraph are one row.
                const rows = [], rowBoxes = [];
                const para = (i) => cps.slice(0, i).filter((c) => c === '\n').length;
                ranges.forEach(([a, b], i) => {
                    const bx = boxes[i], last = rows.length && rows[rows.length - 1];
                    const pb = last && rowBoxes[rowBoxes.length - 1];
                    const same = last && para(a) === para(last[0]) &&
                        Math.abs((bx.y1 + bx.y2) / 2 - (pb.lastY1 + pb.lastY2) / 2) < Math.min(bx.y2 - bx.y1, pb.lastY2 - pb.lastY1) * 0.5;
                    if (same) {
                        last[1] = b;
                        Object.assign(pb, { x1: Math.min(pb.x1, bx.x1), y1: Math.min(pb.y1, bx.y1), x2: Math.max(pb.x2, bx.x2), y2: Math.max(pb.y2, bx.y2), lastY1: bx.y1, lastY2: bx.y2 });
                    } else {
                        rows.push([a, b]);
                        rowBoxes.push(Object.assign({}, bx, { lastY1: bx.y1, lastY2: bx.y2 }));
                    }
                });
                if (rows.length < 2) { App.status('There is only one line to split', true); return; }
                ranges = rows;
                boxes.splice(0, boxes.length, ...rowBoxes);
            }

            // A title per piece, moved onto the original's.
            const c0 = (v.textCenter || [0.5, 0.5]).slice();
            for (const [i, [a, b]] of ranges.entries()) {
                App.status('Splitting: ' + (i + 1) + ' of ' + ranges.length + '…');
                const own = TA_STYLES.serialise(per.slice(a, b + 1));
                const bullets = this.bulletsFor(v, cps, a);
                const pieceText = cps.slice(a, b + 1).join('');
                const quietOwn = TA_STYLES.serialise(per.slice(a, b + 1).map((f) => Object.assign({}, f || {}, { color: '1 1 1 1' })));
                const layer = await App.call('add', { ...into, start: l.start, length: len, fromTrack: l.track + 1,
                    values: Object.assign({}, base, bullets, this.QUIET, { textString: pieceText, textStyles: quietOwn }) });
                made.push(layer.uid);
                const nb = await this.box(layer.uid, frame), ob = boxes[i];
                const dx = (ob.x1 + ob.x2) / 2 - (nb.x1 + nb.x2) / 2;
                const dy = (ob.y1 + ob.y2) / 2 - (nb.y1 + nb.y2) / 2;
                const back = {};
                for (const k of Object.keys(this.QUIET)) back[k] = base[k];
                await App.call('write', { keys: [layer.key], label: 'Text Animator Layout: split',
                    values: Object.assign(back, bullets, { textStyles: own, textCenter: [c0[0] + dx, c0[1] - dy] }) });
                pieces.push(layer);
            }
            // Each piece keeps the original's effect (Effects page), if it has
            // one. Pieces stay even if it cannot be put on; the original's
            // label is not needed: a chain built by hand is copied too.
            for (const [i, layer] of pieces.entries()) {
                App.status('Splitting: the effect on ' + (i + 1) + ' of ' + pieces.length + '…');
                try {
                    await App.call('copyEffect', { from: l.key, to: layer.key });
                } catch (e) {
                    if (/no effect on that title/i.test(e.message)) break;
                    lost = e.message;
                }
            }
            await App.call('enable', { uid: l.uid, on: false });
        } catch (e) {
            App.status('Split: ' + e.message, true);
            if (scratch) { try { await App.call('remove', { uids: [scratch.uid] }); } catch { /* leave it */ } }
            if (made.length) await App.load('uids', made);
            return;
        }
        await App.load('uids', made);
        if (lost) { App.status('Split, but not every piece has the effect: ' + lost, true); return; }
        App.status('Split into' + made.length + ' ' + this.NAMES[mode] + ' titles on V' + (l.track + 1) + ' up' + (App.design ? ' in place of the original' : '; the original is turned off on V' + l.track));
    },
};
