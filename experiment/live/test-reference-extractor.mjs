// Offline reference-extractor gate. The child has a hard wall-clock deadline.
// node experiment/live/test-reference-extractor.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

if (!process.argv.includes("--worker")) {
  const child = spawnSync(process.execPath,
    ["--max-old-space-size=256", fileURLToPath(import.meta.url), "--worker"],
    { encoding: "utf8", timeout: 45_000, maxBuffer: 128 * 1024 });
  process.stdout.write(child.stdout ?? "");
  process.stderr.write(child.stderr ?? "");
  if (child.error) console.error(child.error.message);
  process.exit(child.status === 0 && !child.error ? 0 : 1);
}

async function main() {
const here = new URL("./", import.meta.url);
const asset = (name) => new URL(`assets/${name}`, here);
const provenance = JSON.parse(readFileSync(asset("provenance.json"), "utf8"));
assert.equal(provenance.observed_build_id, "tnfy0u");
const loadFixture = (role) => {
  const entry = provenance.assets.find((item) => item.role === role);
  assert.ok(entry, `fixture provenance missing ${role}`);
  const data = readFileSync(new URL(`../../${entry.file}`, here));
  assert.equal(data.length, entry.bytes, `${role} byte count`);
  assert.equal(createHash("sha256").update(data).digest("hex"), entry.sha256, `${role} SHA-256`);
  return data.toString("utf8");
};
const apicore = loadFixture("apicore"), chunk = loadFixture("helper_chunk");
console.log("PASS fixtures: tnfy0u apicore + helper SHA-256 match provenance");
assert.ok(existsSync(new URL("apicore-sandbox.mjs", here)), "reference extractor implementation is missing");
const { extractKeys } = await import("./apicore-sandbox.mjs");
const keys = await extractKeys(apicore, chunk);
assert.deepEqual(Object.keys(keys).sort(), ["istate", "macBytes", "ostate", "prefix", "table"]);
assert.equal(keys.prefix, "uly.");
assert.ok(Number.isInteger(keys.macBytes) && keys.macBytes > 0 && keys.macBytes <= 32);
for (const name of ["istate", "ostate"]) {
  assert.equal(keys[name].length, 8);
  assert.ok(keys[name].every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff));
}
assert.equal(keys.table.length, 1024);
assert.ok(keys.table.every((n) => Number.isInteger(n) && n >= 0 && n <= 255));
console.log(`PASS extracted: prefix=${keys.prefix} macBytes=${keys.macBytes} midstates=8+8 words table=${keys.table.length} bytes`);
console.log("PASS independent checks: 5 signed URLs; Unicode response decrypts at 3 offsets across table wraparound");

// Test-only alterations run exclusively in the same VM as the saved fixture.
const append = (source, addition) => source.replace(/(?=export\s*\{[^}]*\};?\s*$)/, `${addition}\n`);
const badSignatures = append(apicore, `
  const __negativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...args) {
    const parsed = new URL(url, location.href), token = parsed.searchParams.get("_");
    if (token) parsed.searchParams.set("_", token.replace(/\\.[A-Za-z0-9_-]/, part => part === ".A" ? ".B" : ".A"));
    return __negativeOpen.call(this, method, parsed.href, ...args);
  };
`);
await assert.rejects(extractKeys(badSignatures, chunk), /no candidate reproduces signed URLs/);
console.log("PASS negative control: altered URL MAC rejected");

const badCiphertext = append(apicore, `
  const __negativeSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function(...args) {
    const finish = this.onloadend;
    this.onloadend = function(...events) {
      if (this.getResponseHeader("x-enc") === "2") {
        const envelope = JSON.parse(this.responseText), raw = atob(envelope.e);
        envelope.e = btoa(raw.slice(0, 2) + String.fromCharCode(raw.charCodeAt(2) ^ 1) + raw.slice(3));
        this.response = this.responseText = JSON.stringify(envelope);
      }
      return finish?.apply(this, events);
    };
    return __negativeSend.apply(this, args);
  };
`);
await assert.rejects(extractKeys(badCiphertext, chunk), /planted Unicode decryption/);
console.log("PASS negative control: altered encrypted response rejected");

await assert.rejects(extractKeys("", chunk), /missing or oversized module source/);
await assert.rejects(extractKeys(apicore.replace(/export\s*\{[^}]*\};?\s*$/, ""), chunk), /no trailing named export/);
await assert.rejects(extractKeys('import("https://example.invalid/forbidden.js");export{};', chunk), /unsupported extra import/);
await assert.rejects(extractKeys('export{};', chunk), /unsupported module binding/);
console.log("PASS negative controls: empty, missing-export, dynamic-import and unsupported modules rejected");

const realmProbe = append(apicore, `
  if (typeof process !== "undefined" || typeof require !== "undefined" || typeof fetch !== "undefined" || typeof Buffer !== "undefined")
    throw Error("unexpected host/network binding");
  if (Function("return this")() !== globalThis) throw Error("Function escaped realm");
  Function("globalThis.__referenceIsolationSentinel = true")();
`);
const isolatedKeys = await extractKeys(realmProbe, chunk);
assert.deepEqual(isolatedKeys, keys, "fresh realm should yield identical independently captured keys");
assert.equal(globalThis.__referenceIsolationSentinel, undefined);
console.log("PASS realm checks: repeated extraction stable; dynamic Function remains in VM; no host/network bindings");

await assert.rejects(extractKeys(append(apicore, "while (true) {}"), chunk), /Script execution timed out/);
console.log("PASS deadline control: synchronous infinite loop interrupted by VM timeout");
await assert.rejects(extractKeys(append(apicore, "Promise.resolve().then(() => { while (true) {} });"), chunk), /Script execution timed out/);
console.log("PASS deadline control: Promise microtask infinite loop interrupted by VM timeout");

// Build only the apicore's reachable static named-import graph. Main is not
// evaluated: it is discovery evidence, not part of the key module graph.
const { extractModuleKeys } = await import("./apicore-sandbox.mjs");
assert.equal(typeof extractModuleKeys, "function", "bounded module graph extraction API is missing");
const graphBase = "https://comix.to/reference/", graphEntry = graphBase + "apicore.js";
const helperSpecifier = /import\s*\{[^}]*\}\s*from\s*["']([^"']+)["']/.exec(apicore)[1];
const legacyGraph = { entry: graphEntry, modules: {
  [graphEntry]: { source: apicore, imports: { [helperSpecifier]: new URL(helperSpecifier, graphEntry).href } },
  [new URL(helperSpecifier, graphEntry).href]: { source: chunk, imports: {} },
} };
assert.deepEqual(await extractModuleKeys(legacyGraph), keys);
const diamond = structuredClone(legacyGraph);
const module = (name, source, imports = {}) => { diamond.modules[graphBase + name] = { source, imports }; };
module("shared.js", 'const marker = globalThis.__referenceShared = (globalThis.__referenceShared ?? 0) + 1; export{marker};');
for (const name of ["left.js", "right.js"]) module(name, 'import{marker}from"./shared.js";export{marker};', { "./shared.js": graphBase + "shared.js" });
diamond.modules[graphEntry].source = 'import{marker as left}from"./left.js";import{marker as right}from"./right.js";' +
  append(apicore, 'if(left !== 1 || right !== 1 || globalThis.__referenceShared !== 1) throw Error("shared module evaluated twice");');
Object.assign(diamond.modules[graphEntry].imports, { "./left.js": graphBase + "left.js", "./right.js": graphBase + "right.js" });
assert.deepEqual(await extractModuleKeys(diamond), keys);
assert.equal(globalThis.__referenceShared, undefined);
console.log("PASS graph: legacy equivalence; aliased imports, nested/shared module evaluated once inside VM");
const rejectGraph = async (change, expected) => {
  const bad = structuredClone(legacyGraph);
  change(bad);
  await assert.rejects(extractModuleKeys(bad), expected);
};
await rejectGraph(g => { delete g.modules[new URL(helperSpecifier, graphEntry).href]; }, /missing or mismatched module dependency/);
await rejectGraph(g => { g.modules[graphEntry].imports = {}; }, /unmapped module import/);
await rejectGraph(g => { g.modules[graphEntry].imports[helperSpecifier] = graphBase + "missing.js"; }, /missing or mismatched module dependency/);
await rejectGraph(g => {
  const helper = g.modules[new URL(helperSpecifier, graphEntry).href];
  helper.source = 'import{a as cycle}from"./apicore.js";' + chunk;
  helper.imports = { "./apicore.js": graphEntry };
}, /cyclic module graph/);
await rejectGraph(g => { g.modules[graphBase + "unused.js"] = { source: "const x=1;export{x};", imports: {} }; }, /unreachable supplied module/);
await rejectGraph(g => {
  for (let i = 0; i < 16; i++) g.modules[graphBase + `extra${i}.js`] = { source: "const x=1;export{x};", imports: {} };
}, /module count limit/);
await rejectGraph(g => { g.modules[graphEntry].source = " ".repeat(2_000_001); }, /oversized module source/);
await rejectGraph(g => {
  for (let i = 0; i < 5; i++) g.modules[graphBase + `large${i}.js`] = { source: " ".repeat(1_700_000) + "const x=1;export{x};", imports: {} };
}, /aggregate module graph limit/);
await rejectGraph(g => {
  const originalHelper = new URL(helperSpecifier, graphEntry).href;
  for (let i = 0; i < 9; i++) {
    const current = i ? graphBase + `deep${i}.js` : originalHelper;
    const specifier = `./deep${i + 1}.js`;
    g.modules[current] = { source: `import{x}from"${specifier}";export{x};`, imports: { [specifier]: graphBase + `deep${i + 1}.js` } };
  }
  g.modules[graphBase + "deep9.js"] = { source: "const x=1;export{x};", imports: {} };
}, /graph depth limit/);
await rejectGraph(g => {
  g.modules[graphEntry].source = append(apicore, "while(true){}");
  g.modules[new URL(helperSpecifier, graphEntry).href].source = "const x=1;";
}, /no trailing named export/);
console.log("PASS graph guards: missing/unmapped/mismatched imports, cycles, unreachable modules, count/size/depth limits; all modules checked before execution");
for (const build of ["tng7dp", "tpk7dj"]) {
  const manifest = JSON.parse(readFileSync(asset(`${build}/provenance.json`), "utf8"));
  const sources = new Map();
  for (const item of manifest.assets) {
    const data = readFileSync(new URL(`../../${item.file}`, here));
    assert.equal(data.length, item.bytes, `${build}/${item.role} bytes`);
    assert.equal(createHash("sha256").update(data).digest("hex"), item.sha256, `${build}/${item.role} SHA-256`);
    sources.set(item.source_url, data.toString("utf8"));
  }
  const graph = { entry: manifest.assets.find(item => item.role === "apicore").source_url, modules: {} };
  const visit = (url) => {
    if (Object.hasOwn(graph.modules, url)) return;
    assert.ok(sources.has(url), `missing saved module ${url}`);
    const source = sources.get(url), imports = {};
    graph.modules[url] = { source, imports };
    for (const match of source.matchAll(/import\s*\{[^}]*\}\s*from\s*["']([^"']+)["'];?/g)) {
      const resolved = new URL(match[1], url).href;
      imports[match[1]] = resolved;
      visit(resolved);
    }
  };
  visit(graph.entry);
  const current = await extractModuleKeys(graph);
  assert.deepEqual(Object.keys(current).sort(), Object.keys(keys).sort());
  assert.equal(current.table.length, 1024);
  if (build === "tng7dp") {
    const helper = manifest.assets.find(item => item.role === "helper_chunk").source_url;
    assert.deepEqual(current, await extractKeys(sources.get(graph.entry), sources.get(helper)));
  }
  console.log(`PASS ${build}: ${manifest.assets.length} verified assets, ${Object.keys(graph.modules).length} reachable modules, prefix=${current.prefix}, macBytes=${current.macBytes}; 5 observed signing tokens + 3 Unicode decryptions`);
}
}
main().catch(error => {
  console.error(`FAIL reference: ${error?.message ?? error}`);
  console.error(String(error?.stack ?? "").split("\n").filter(line => /^\s+at /.test(line)).slice(0, 8).join("\n"));
  process.exitCode = 1;
});
