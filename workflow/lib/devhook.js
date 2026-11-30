// A development back door: with <data>/dev/enabled present, a .js file dropped in
// <data>/dev/in runs in the main process, as the body of an async function given
// (resolve, ctx), and its result (or error) lands in <data>/dev/out as JSON.
// It lets the bridge be tested from outside the panel. Without the file it does
// nothing at all; install never creates it.
const fs = require('fs');
const path = require('path');
const { log } = require('./log');

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function start(dataDir, getResolve, ctx) {
    const dev = path.join(dataDir, 'dev');
    if (!fs.existsSync(path.join(dev, 'enabled'))) return;
    const inDir = path.join(dev, 'in');
    const outDir = path.join(dev, 'out');
    fs.mkdirSync(inDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    log('devhook: watching', inDir);
    let busy = false;
    setInterval(async () => {
        if (busy) return;
        let files;
        try { files = fs.readdirSync(inDir).filter((f) => f.endsWith('.js')).sort(); } catch { return; }
        if (!files.length) return;
        busy = true;
        for (const f of files) {
            const src = path.join(inDir, f);
            let body = '';
            try { body = fs.readFileSync(src, 'utf8'); fs.rmSync(src); } catch { continue; }
            const t0 = Date.now();
            let out;
            try {
                const resolve = await getResolve();
                const value = await new AsyncFunction('resolve', 'ctx', 'require', body)(resolve, ctx, require);
                out = { ok: true, ms: Date.now() - t0, value };
            } catch (e) {
                out = { ok: false, ms: Date.now() - t0, error: String(e && e.stack || e) };
            }
            let text;
            try { text = JSON.stringify(out, null, 1); } catch (e) { text = JSON.stringify({ ok: false, error: 'unserialisable: ' + e }); }
            fs.writeFileSync(path.join(outDir, f.replace(/\.js$/, '.json')), text);
        }
        busy = false;
    }, 250);
}

module.exports = { start };
