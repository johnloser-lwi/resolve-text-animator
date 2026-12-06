// The plugin's per-character styling string (textStyles):
//   <from>-<to>:<field>=<value>|<field>=<value>;<from>-<to>:...
// Positions are code points of textString from 0, spaces and line breaks
// counted, inclusive. In values, % ; | = : are written %25 %3B %7C %3D %3A.
// Fields: font, style, size, color ("r g b a"), track, base.
(function (root) {
    const FIELDS = ['font', 'style', 'size', 'color', 'track', 'base'];
    const unesc = (s) => s.replace(/%([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
    const esc = (s) => String(s).replace(/[%;|=:]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));

    // -> array (one per code point) of null or { field: string value }
    function parse(enc, length) {
        const per = new Array(length).fill(null);
        for (const run of String(enc || '').split(';')) {
            const m = /^\s*(\d+)-(\d+):(.*)$/.exec(run);
            if (!m) continue;
            const f = {};
            for (const kv of m[3].split('|')) {
                const i = kv.indexOf('=');
                if (i > 0) f[kv.slice(0, i)] = unesc(kv.slice(i + 1));
            }
            for (let p = +m[1]; p <= +m[2] && p < length; p++) per[p] = Object.assign({}, f);
        }
        return per;
    }

    function serialise(per) {
        const key = (f) => (f ? FIELDS.filter((k) => f[k] !== undefined && f[k] !== '').map((k) => k + '=' + (k === 'color' ? f[k] : esc(f[k]))).join('|') : '');
        const runs = [];
        let p = 0;
        while (p < per.length) {
            const k = key(per[p]);
            let q = p;
            while (q + 1 < per.length && key(per[q + 1]) === k) q++;
            if (k) runs.push(p + '-' + q + ':' + k);
            p = q + 1;
        }
        return runs.join(';');
    }

    // Sets (or with value null, clears) fields over [a, b].
    function apply(per, a, b, fields) {
        for (let p = a; p <= b && p < per.length; p++) {
            const f = Object.assign({}, per[p] || {});
            for (const [k, v] of Object.entries(fields)) {
                if (v === null || v === undefined || v === '') delete f[k];
                else f[k] = String(v);
            }
            per[p] = Object.keys(f).length ? f : null;
        }
        return per;
    }

    // A character's styling as CSS, roughly, for the panel to show it in its
    // own type: { property: value }, {} for none.
    function css(f) {
        const o = {};
        if (!f) return o;
        if (f.color) {
            const c = f.color.split(' ').map(Number);
            o.color = 'rgb(' + c.slice(0, 3).map((x) => Math.round(Math.max(0, Math.min(1, x || 0)) * 255)).join(',') + ')';
        }
        if (+f.size > 0) o.fontSize = Math.max(0.4, Math.min(2.5, +f.size)) + 'em';
        if (f.font) o.fontFamily = JSON.stringify(f.font) + ', inherit';
        if (f.style) {
            if (/bold|black|heavy|semi|demi|extra|ultra/i.test(f.style)) o.fontWeight = /semi|demi/i.test(f.style) ? '600' : '700';
            if (/light|thin|hairline/i.test(f.style)) o.fontWeight = '300';
            if (/italic|oblique/i.test(f.style)) o.fontStyle = 'italic';
        }
        if (+f.track) o.letterSpacing = Math.max(-0.5, Math.min(2, +f.track)) + 'em';
        if (+f.base) { o.position = 'relative'; o.top = (-Math.max(-1, Math.min(1, +f.base))) + 'em'; }
        return o;
    }

    const api = { parse, serialise, apply, css, FIELDS };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.TA_STYLES = api;
})(this);
