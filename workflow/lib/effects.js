// Effects after a Text Animator Title: a set of Fusion nodes (pasted from
// Fusion, kept as a template) between the title's group and MediaOut. This
// file only reads Fusion's text: a pasted set into plain steps (nodes, their
// settings, their links) that ta.effects builds live in the comp, and a
// title's exported comp back into a template. The comp is never imported
// back (that empties the Edit page inspector until the project is reopened),
// except to take out an effect an older version put inside the group.
//
// The nodes are named TAPost_<name> so they can be found again; the group
// remembers the template's name (its data "taPost").
const F = require('./fusionfile');

const PREFIX = 'TAPost_';

// What a pasted set holds: its nodes in order, which one takes the picture
// first (head) and which one gives it last (tail).
function describeSet(text) {
    const root = F.parse(text);
    const tools = F.get(root, 'Tools');
    const list = F.entries(tools);
    if (!list.length) throw new Error('No Fusion nodes in that text. Copy the nodes in Fusion (Cmd+C) and paste them here.');
    const names = new Set(list.map((it) => it.key.v));
    const fed = new Set(), feedsOther = new Set();
    let outsideInput = null;                       // an input the set takes from outside it
    for (const it of list) {
        for (const inp of F.entries(F.get(it.value, 'Inputs'))) {
            const src = F.text(F.get(inp.value, 'SourceOp'));
            if (!src) continue;
            if (names.has(src)) { fed.add(it.key.v); feedsOther.add(src); }
            else if (!outsideInput) outsideInput = { node: it.key.v, input: inp.key.v };
        }
    }
    const head = (outsideInput && outsideInput.node) || list.map((it) => it.key.v).find((k) => !fed.has(k));
    const tail = [...list].reverse().map((it) => it.key.v).find((k) => !feedsOther.has(k));
    if (!head || !tail) throw new Error('Could not tell where the chain of nodes starts and ends.');
    return {
        root, tools, list, head, tail,
        nodes: list.map((it) => ({ name: it.key.v, type: it.value.ctor })),
        headType: F.get(tools, head).ctor,
        headInput: outsideInput && outsideInput.node === head ? outsideInput.input : null,
    };
}

function findGroup(comp, tool) {
    for (const it of F.entries(F.get(comp, 'Tools'))) {
        if (it.value.ctor === 'GroupOperator' && F.get(F.get(it.value, 'Tools'), tool)) return it;
    }
    return null;
}

// The effect on a comp file's text: set (template) or taken out (null).
// mainInput: the head's picture input. Returns the new text.
function applyToComp(compText, tool, template, mainInput) {
    const comp = F.parse(compText);
    const g = findGroup(comp, tool);
    if (!g) throw new Error('This title is not a group (an older macro title?), so effects cannot go inside it.');
    const gtools = F.get(g.value, 'Tools');
    gtools.items = gtools.items.filter((it) => !(it.key && it.key.kind !== 'num' && String(it.key.v).startsWith(PREFIX)));

    let last = tool;
    if (template) {
        const set = describeSet(template.text);
        const rename = (k) => PREFIX + k;
        const names = new Set(set.list.map((it) => it.key.v));
        for (const it of set.list) {
            for (const inp of F.entries(F.get(it.value, 'Inputs'))) {
                const src = F.text(F.get(inp.value, 'SourceOp'));
                if (!src) continue;
                if (names.has(src)) F.set(inp.value, 'SourceOp', F.str(rename(src)));
                // From outside the set: the head's picture comes from the
                // Text Animator node (set just below); anything else from
                // outside (a mask, say) has nothing to connect to here.
                else F.del(F.get(it.value, 'Inputs'), inp.key.v);
            }
        }
        const head = F.get(set.tools, set.head);
        let inputs = F.get(head, 'Inputs');
        if (!inputs) { inputs = F.table(null); F.set(head, 'Inputs', inputs); }
        F.set(inputs, mainInput, F.table('Input', [
            { key: { kind: 'name', v: 'SourceOp' }, value: F.str(tool) },
            { key: { kind: 'name', v: 'Source' }, value: F.str('Output') },
        ]));
        // To the right of the Text Animator node, keeping the set's own layout.
        const pos = (node) => {
            const p = F.get(F.get(node, 'ViewInfo'), 'Pos');
            return p && p.items.length >= 2 ? [parseFloat(p.items[0].value.text) || 0, parseFloat(p.items[1].value.text) || 0] : null;
        };
        const tp = pos(F.get(gtools, tool)) || [0, 0];
        const hp = pos(head) || [0, 0];
        set.list.forEach((it, i) => {
            const p = pos(it.value) || [hp[0] + 110 * i, hp[1]];
            const xy = F.table(null, [{ key: null, value: F.num(tp[0] + 110 + (p[0] - hp[0])) }, { key: null, value: F.num(tp[1] + (p[1] - hp[1])) }]);
            let vi = F.get(it.value, 'ViewInfo');
            if (!vi) { vi = F.table('OperatorInfo'); F.set(it.value, 'ViewInfo', vi); }
            F.set(vi, 'Pos', xy);
            gtools.items.push({ key: { kind: 'name', v: rename(it.key.v) }, value: it.value });
        });
        last = rename(set.tail);
    }

    routeOutputs(comp, g, tool, last);
    setLabel(g, template ? template.name : null);
    return F.write(comp) + '\n';
}

// The group's output, and anything outside the group taking the title's
// picture, take it from `last`. (In the file, a node outside the group names
// the node inside it: MediaOut1 <- TextAnimator1.)
function routeOutputs(comp, g, tool, last) {
    const isOurs = (src) => src === tool || (src && src.startsWith(PREFIX));
    for (const o of F.entries(F.get(g.value, 'Outputs'))) {
        if (isOurs(F.text(F.get(o.value, 'SourceOp')))) {
            F.set(o.value, 'SourceOp', F.str(last));
            F.set(o.value, 'Source', F.str('Output'));
        }
    }
    for (const it of F.entries(F.get(comp, 'Tools'))) {
        if (it === g) continue;
        for (const inp of F.entries(F.get(it.value, 'Inputs'))) {
            if (isOurs(F.text(F.get(inp.value, 'SourceOp')))) {
                F.set(inp.value, 'SourceOp', F.str(last));
                F.set(inp.value, 'Source', F.str('Output'));
            }
        }
    }
}

// What the group says it carries: a template's name, "Custom" once edited
// node by node, nothing when empty.
function setLabel(g, label) {
    let cd = F.get(g.value, 'CustomData');
    if (!cd) { cd = F.table(null); F.set(g.value, 'CustomData', cd); }
    if (label) F.set(cd, 'taPost', F.str(label)); else F.del(cd, 'taPost');
}

const isPost = (it) => it.key && it.key.kind !== 'num' && String(it.key.v).startsWith(PREFIX);
const sources = (node) => F.entries(F.get(node, 'Inputs')).map((inp) => ({ input: inp.key.v, from: F.text(F.get(inp.value, 'SourceOp')) }));

// A chain in picture order among `tools` (a Tools table): from the title,
// each next node is the one taking its picture from the last. (In the file a
// node outside the group names the node inside it: TextAnimator1, or the
// group's own name.) Nodes off the line (a branch of a pasted set) follow at
// the end, marked loose.
function readChain(tools, starts) {
    const posts = F.entries(tools).filter(isPost);
    const chain = [], used = new Set();
    for (let prev = new Set(starts); ;) {
        const next = posts.find((it) => !used.has(it.key.v) && sources(it.value).some((s) => prev.has(s.from)));
        if (!next) break;
        const input = sources(next.value).find((s) => prev.has(s.from)).input;
        chain.push({ name: next.key.v, type: next.value.ctor, node: next.value, mainInput: input });
        used.add(next.key.v);
        prev = new Set([next.key.v]);
    }
    for (const it of posts) if (!used.has(it.key.v)) chain.push({ name: it.key.v, type: it.value.ctor, node: it.value, mainInput: null, loose: true });
    return chain;
}

// A title's effect in its exported comp: at the top of the comp, or (put
// there by an older version) inside the group.
function chainIn(comp, tool) {
    const g = findGroup(comp, tool);
    const top = readChain(F.get(comp, 'Tools'), [tool, g && g.key.v].filter(Boolean));
    if (top.length || !g) return top;
    const inside = readChain(F.get(g.value, 'Tools'), [tool]);
    // A Fusion layout's group holds every layer's chain: this layer's line only.
    return /^TextAnimatorLayout/.test(g.key.v) ? inside.filter((c) => !c.loose) : inside;
}

// A title's chain as a template: the nodes' own text, without our prefix and
// without the link to the Text Animator node (made again when applied).
// from: start the chain at this node instead (a Fusion layout's merge, for
// the whole layout's effect).
function templateFrom(compText, tool, from) {
    const comp = F.parse(compText);
    const g = findGroup(comp, tool);
    const chain = from && g ? readChain(F.get(g.value, 'Tools'), [from]).filter((c) => !c.loose) : chainIn(comp, tool);
    if (!chain.length) throw new Error('There is no effect on that title to keep.');
    const strip = (n) => (n && n.startsWith(PREFIX) ? n.slice(PREFIX.length) : n);
    const items = chain.map((c) => {
        const node = JSON.parse(JSON.stringify(c.node));
        for (const inp of F.entries(F.get(node, 'Inputs'))) {
            // (A plain setting has no SourceOp: kept as it is, whatever `from` is.)
            const src = F.text(F.get(inp.value, 'SourceOp'));
            if (!src) continue;
            if (src === tool || src === from || (g && src === g.key.v)) F.del(F.get(node, 'Inputs'), inp.key.v);
            else if (src.startsWith(PREFIX)) F.set(inp.value, 'SourceOp', F.str(strip(src)));
        }
        return { key: { kind: 'name', v: strip(c.name) }, value: node };
    });
    const root = F.table(null, [{ key: { kind: 'name', v: 'Tools' }, value: F.table('ordered()', items) }]);
    return { text: F.write(root) + '\n', headInput: chain[0].mainInput, nodes: chain.map((c) => ({ name: strip(c.name), type: c.type })) };
}

// A setting's value as plain JS, when it is one Fusion takes back through
// SetInput: a number, text, an id, a point. Anything else (gradients,
// shapes, animation) is left out.
function plain(v) {
    if (!v) return undefined;
    if (v.t === 'raw') {
        if (/^["'[]/.test(v.text)) return F.text(v);
        if (v.text === 'true') return 1;
        if (v.text === 'false') return 0;
        const n = Number(v.text);
        return Number.isFinite(n) ? n : undefined;
    }
    if (v.ctor === 'FuID') return v.items[0] ? F.text(v.items[0].value) : undefined;
    if (v.ctor === null && v.items.length >= 2 && v.items.length <= 4 &&
        v.items.every((it) => !it.key && it.value.t === 'raw' && Number.isFinite(Number(it.value.text)))) return v.items.map((it) => Number(it.value.text));
    return undefined;
}

// A template's nodes as steps for ta.effects { op: 'set' }: each node's
// type, settings and links to the others; the head (takes the title's
// picture, on headInput or its main input) and the tail (gives it on).
function templateNodes(text, headInput) {
    const set = describeSet(text);
    const names = new Set(set.list.map((it) => it.key.v));
    const nodes = set.list.map((it) => {
        const type = it.value.ctor;
        if (!type || /^(GroupOperator|MacroOperator)$/.test(type)) {
            throw new Error('"' + it.key.v + '" is a group or macro; copy the nodes inside it instead.');
        }
        const values = [], links = [];
        for (const inp of F.entries(F.get(it.value, 'Inputs'))) {
            const src = F.text(F.get(inp.value, 'SourceOp'));
            if (src) { if (names.has(src)) links.push([inp.key.v, src]); continue; }
            const v = plain(F.get(inp.value, 'Value'));
            if (v !== undefined) values.push([inp.key.v, v]);
        }
        const pt = F.get(it.value, 'PassThrough');
        return { name: it.key.v, type, values, links, bypass: !!pt && pt.text === 'true' };
    });
    return { nodes, head: set.head, tail: set.tail, headInput: headInput || set.headInput || null };
}

// Which template a comp file's title carries, if any.
// (An Edit-page title's node sits in a MacroOperator, a layout's in a group.)
function effectOf(compText, tool) {
    const g = F.entries(F.get(F.parse(compText), 'Tools')).find((it) =>
        /^(GroupOperator|MacroOperator)$/.test(it.value.ctor) && F.get(F.get(it.value, 'Tools'), tool));
    return g ? (F.text(F.get(F.get(g.value, 'CustomData'), 'taPost')) || null) : null;
}

module.exports = { describeSet, templateNodes, applyToComp, effectOf, chainIn, templateFrom, PREFIX };
