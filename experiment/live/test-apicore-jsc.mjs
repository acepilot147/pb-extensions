// Run src/ComixTo/ComixApicore.ts in a bare vm realm — no URL, TextEncoder,
// atob, Buffer, timers (roughly Paperback's JavaScriptCore) — against saved
// apicore builds, and check that booting apicore leaves the realm's built-ins alone.
//
//   node experiment/live/test-apicore-jsc.mjs <apicore.js> <chunk.js> [expectPrefix]
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import assert from "node:assert/strict";
import { snapshot as takeSnapshot, assertUnchanged } from "./runtime-test-utils.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ts = createRequire(join(ROOT, "package.json"))("typescript");
const [apicorePath, chunkPath, expectPrefix] = process.argv.slice(2);

const realm = vm.createContext({});
const missing = vm.runInContext("['URL','TextEncoder','TextDecoder','atob','btoa','Buffer','setTimeout','process','require','fetch'].filter(n => typeof globalThis[n] !== 'undefined')", realm);
if (missing.length) throw new Error("realm unexpectedly has: " + missing);

const cache = {};
const load = (name) => {
    if (cache[name]) return cache[name].exports;
    const src = readFileSync(join(ROOT, "src/ComixTo", name + ".ts"), "utf8");
    const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
    const module = (cache[name] = { exports: {} });
    vm.runInContext(`(function(exports, require, module){${js}\n})`, realm)(module.exports, (r) => load(r.replace("./", "")), module);
    return module.exports;
};

const snapshot = () => takeSnapshot(realm);

const { extractApicoreKeys, extractApicoreModuleKeys, apicoreImports } = load("ComixApicore");
const before = snapshot();
const t0 = Date.now();
let k;
try {
    const manifestPath = join(dirname(apicorePath), "provenance.json");
    if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        const assets = new Map(manifest.assets.map(a => [a.source_url, a]));
        const entry = manifest.assets.find(a => basename(a.file) === basename(apicorePath))?.source_url;
        assert.ok(entry, "entry must be present in fixture manifest");
        const graph = { entry, modules: Object.create(null) };
        function visit(url) {
            if (graph.modules[url]) return;
            const asset = assets.get(url);
            assert.ok(asset, "missing fixture dependency " + url);
            const bytes = readFileSync(join(dirname(apicorePath), basename(asset.file)));
            assert.equal(createHash("sha256").update(bytes).digest("hex"), asset.sha256);
            const source = bytes.toString("utf8"), imports = Object.create(null);
            graph.modules[url] = { source, imports };
            for (const specifier of apicoreImports(source)) {
                imports[specifier] = new URL(specifier, url).href;
                visit(imports[specifier]);
            }
        }
        visit(entry);
        k = await extractApicoreModuleKeys(graph);
    } else {
        k = await extractApicoreKeys(readFileSync(apicorePath, "utf8"), readFileSync(chunkPath, "utf8"));
    }
} catch (error) {
    console.error(error.message);
    console.error(String(error.stack).split("\n").filter(line => line.startsWith("    at ")).slice(0, 6).join("\n"));
    process.exit(1);
}
const ms = Date.now() - t0;
const after = snapshot();
console.log(`key ${k.prefix} macBytes=${k.macBytes} istate[0]=0x${k.istate[0].toString(16)} table=${k.table.length}B  ${ms}ms`);
assertUnchanged(before, after);
console.log("built-in identities, prototypes and descriptors untouched");
const negative = vm.createContext({});
const baseline = takeSnapshot(negative);
vm.runInContext("Object.keys = () => []", negative);
assert.throws(() => assertUnchanged(baseline, takeSnapshot(negative)), /descriptor value changed/);
console.log("integrity negative control: PASS");
if (expectPrefix && k.prefix !== expectPrefix) { console.log(`expected ${expectPrefix}`); process.exit(1); }
