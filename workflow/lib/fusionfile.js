// Fusion's text formats (.comp, .setting, copied nodes) are Lua table
// literals. This reads them into a small tree, edits nothing by itself, and
// writes them back out -- so the panel can change a title's comp as a FILE
// and hand it to Resolve, rather than restructuring a live comp from a script
// (which brought Resolve down).
//
// A table:  { t: 'table', ctor: 'GroupOperator' | 'ordered()' | null,
//             items: [{ key: { kind: 'name' | 'str' | 'num', v }, value } |
//                     { key: null, value }] }
// Anything else is kept exactly as written: { t: 'raw', text }.

function parse(text) {
    let i = 0;
    const n = text.length;
    const fail = (msg) => { throw new Error('Fusion text, character ' + i + ': ' + msg); };

    function skip() {
        for (;;) {
            while (i < n && /\s/.test(text[i])) i++;
            if (text.startsWith('--', i)) {
                const long = /^--\[(=*)\[/.exec(text.slice(i, i + 20));
                if (long) {
                    const end = text.indexOf(']' + long[1] + ']', i);
                    i = end < 0 ? n : end + long[1].length + 2;
                } else {
                    while (i < n && text[i] !== '\n') i++;
                }
                continue;
            }
            break;
        }
    }

    function string() {
        const q = text[i];
        const start = i++;
        while (i < n && text[i] !== q) i += text[i] === '\\' ? 2 : 1;
        if (i >= n) fail('unfinished string');
        i++;
        return { t: 'raw', text: text.slice(start, i) };
    }

    function longString() {
        const m = /^\[(=*)\[/.exec(text.slice(i, i + 20));
        const end = text.indexOf(']' + m[1] + ']', i);
        if (end < 0) fail('unfinished long string');
        const start = i;
        i = end + m[1].length + 2;
        return { t: 'raw', text: text.slice(start, i) };
    }

    function name() {
        const m = /^[A-Za-z_][\w.]*/.exec(text.slice(i, i + 200));
        if (!m) fail('expected a name');
        i += m[0].length;
        return m[0];
    }

    function value() {
        skip();
        const c = text[i];
        if (c === '{') return table(null);
        if (c === '"' || c === "'") return string();
        if (c === '[' && /^\[=*\[/.test(text.slice(i, i + 20))) return longString();
        const num = /^-?(0x[\da-fA-F]+|(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?)/.exec(text.slice(i, i + 64));
        if (num && (c === '-' || /[\d.]/.test(c))) { i += num[0].length; return { t: 'raw', text: num[0] }; }
        if (/[A-Za-z_]/.test(c)) {
            const id = name();
            skip();
            if (id === 'ordered' && text[i] === '(') {
                i++; skip();
                if (text[i] !== ')') fail('expected ) after ordered(');
                i++; skip();
                return table('ordered()');
            }
            if (text[i] === '{') return table(id);
            return { t: 'raw', text: id };           // true, false, nil, a bare name
        }
        fail('unexpected ' + JSON.stringify(c));
    }

    function table(ctor) {
        if (text[i] !== '{') fail('expected {');
        i++;
        const items = [];
        for (;;) {
            skip();
            if (text[i] === '}') { i++; break; }
            let key = null;
            if (text[i] === '[' && !/^\[=*\[/.test(text.slice(i, i + 20))) {
                i++;
                const k = value();
                skip();
                if (text[i] !== ']') fail('expected ]');
                i++; skip();
                if (text[i] !== '=') fail('expected =');
                i++;
                key = /^["']/.test(k.text) ? { kind: 'str', v: unquote(k.text) } : { kind: 'num', v: k.text };
            } else {
                const save = i;
                const m = /^[A-Za-z_]\w*\s*=(?!=)/.exec(text.slice(i, i + 200));
                if (m) {
                    key = { kind: 'name', v: /^[A-Za-z_]\w*/.exec(m[0])[0] };
                    i += m[0].length;
                } else i = save;
            }
            items.push({ key, value: value() });
            skip();
            if (text[i] === ',' || text[i] === ';') i++;
        }
        return { t: 'table', ctor, items };
    }

    skip();
    const root = value();
    skip();
    if (i < n) fail('text after the end');
    return root;
}

function unquote(lit) {
    if (lit.startsWith('[')) return lit.replace(/^\[=*\[\n?/, '').replace(/\]=*\]$/, '');
    const body = lit.slice(1, -1);
    return body.replace(/\\(\d{1,3}|.)/g, (m, c) => {
        if (/^\d+$/.test(c)) return String.fromCharCode(+c);
        return { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'", a: '\x07', b: '\b', f: '\f', v: '\v' }[c] ?? c;
    });
}

function quote(s) {
    return '"' + String(s).replace(/[\\"\n\r\t]/g, (c) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' })[c]) + '"';
}

const str = (s) => ({ t: 'raw', text: quote(s) });
const num = (x) => ({ t: 'raw', text: String(Math.round(x * 1000) / 1000) });

function keyText(k) {
    if (k.kind === 'name') return k.v;
    if (k.kind === 'num') return '[' + k.v + ']';
    return '[' + quote(k.v) + ']';
}

// Short tables of plain values stay on one line, as Fusion writes them.
function inline(tab) {
    return tab.ctor === null && tab.items.length <= 4 && tab.items.every((it) => it.value.t === 'raw' && it.value.text.length < 40);
}

function write(v, depth = 0) {
    if (v.t === 'raw') return v.text;
    const head = v.ctor ? v.ctor + ' ' : '';
    if (!v.items.length) return head + '{ }';
    if (inline(v)) return head + '{ ' + v.items.map((it) => (it.key ? keyText(it.key) + ' = ' : '') + it.value.text).join(', ') + ' }';
    const pad = '\t'.repeat(depth + 1);
    const lines = v.items.map((it) => pad + (it.key ? keyText(it.key) + ' = ' : '') + write(it.value, depth + 1) + ',');
    return head + '{\n' + lines.join('\n') + '\n' + '\t'.repeat(depth) + '}';
}

// --- helpers on tables -------------------------------------------------------

const isTable = (v) => v && v.t === 'table';
function find(tab, name) { return isTable(tab) ? tab.items.find((it) => it.key && it.key.kind !== 'num' && it.key.v === name) : undefined; }
function get(tab, name) { const it = find(tab, name); return it ? it.value : undefined; }
function set(tab, name, value) {
    const it = find(tab, name);
    if (it) it.value = value;
    else tab.items.push({ key: { kind: /^[A-Za-z_]\w*$/.test(name) ? 'name' : 'str', v: name }, value });
}
function del(tab, name) { tab.items = tab.items.filter((it) => !(it.key && it.key.kind !== 'num' && it.key.v === name)); }
// The named entries that are tables: a node list's nodes, in order.
function entries(tab) { return isTable(tab) ? tab.items.filter((it) => it.key && it.key.kind !== 'num' && isTable(it.value)) : []; }
function text(v) { return v && v.t === 'raw' && /^["'[]/.test(v.text) ? unquote(v.text) : undefined; }

module.exports = { parse, write, get, set, del, find, entries, text, str, num, table: (ctor, items) => ({ t: 'table', ctor, items: items || [] }) };
