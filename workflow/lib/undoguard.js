// Resolve undo steps that span several writes (a drag in the panel): the first
// write opens the step in the clip's comp (StartUndo), the last closes it
// (EndUndo). If the last write never comes -- a slider let go where it
// started sends no change event, a panel rebuilt or closed mid-drag drops its
// release -- the comp is left with an undo step open, and Resolve then treats
// every later change to that clip, the Inspector's own included, as part of
// an unfinished edit. (Suspected cause of the Edit page no longer redrawing
// on Inspector changes after effect settings were dragged in the panel, until
// the project is reopened. Not yet confirmed in Resolve.)
//
// So the panel's main process keeps the truth about which comps have a step
// open: it turns each requested undo mode into what is right for that comp
// now, and closes a step left idle.
const { runLua } = require('./fusion');

const IDLE_MS = 2000;
const open = new Map();   // uid -> { comp, timer }

function disarm(uid) {
    const o = open.get(uid);
    if (o) clearTimeout(o.timer);
    open.delete(uid);
}

async function close(uid, log) {
    const o = open.get(uid);
    if (!o) return;
    disarm(uid);
    try { await runLua(o.comp, 'comp:EndUndo(true)\nreturn true', {}, 3000); } catch (e) { if (log) log('undo close', uid, String(e)); }
}

function arm(uid, comp, log) {
    const o = open.get(uid);
    if (o) clearTimeout(o.timer);
    const timer = setTimeout(() => { close(uid, log); }, IDLE_MS);
    open.set(uid, { comp, timer });
}

// Before a write to this clip's comp: the undo mode to use. A new drag ('begin',
// or a single write 'both') first closes a step left open; a drag's middle or
// end whose step was closed for it opens a new one or wraps itself.
async function mode(uid, undo, log) {
    undo = undo || 'both';
    const o = open.get(uid);
    if (o) clearTimeout(o.timer);
    if (o && (undo === 'begin' || undo === 'both')) await close(uid, log);
    if (!o && undo === 'none') return 'begin';
    if (!o && undo === 'end') return 'both';
    return undo;
}

// After the write (whether it worked or not -- the step is opened before
// anything that can fail): what is now open.
function after(uid, comp, undo, log) {
    if (undo === 'begin' || undo === 'none') arm(uid, comp, log);
    else disarm(uid);
}

// Runs one request's writes to one clip with the guard: fn(item, undoMode) for
// each item (titles in that clip). The clip gets one step: the first write
// opens it, the last closes it, the ones between write bare.
async function guarded(uid, comp, undo, items, fn, log) {
    const m = await mode(uid, undo, log);
    const opens = m === 'begin' || m === 'both', closes = m === 'end' || m === 'both';
    const results = [];
    try {
        for (let i = 0; i < items.length; i++) {
            const first = i === 0, last = i === items.length - 1;
            const s = first && opens ? (last && closes ? 'both' : 'begin') : (last && closes ? 'end' : 'none');
            results.push(await fn(items[i], s));
        }
    } finally { after(uid, comp, m, log); }
    return results;
}

function anyOpen() { return open.size > 0; }

async function closeAll(log) {
    await Promise.all([...open.keys()].map((uid) => close(uid, log)));
}

module.exports = { guarded, anyOpen, closeAll, IDLE_MS };
