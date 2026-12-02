import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as resolver from "../src/core/resolve-config-value.ts";
const root = process.env.TEST_FIXTURE_ROOT;
const shell = process.env.TEST_FIXTURE_SHELL;
const originalCwd = process.cwd();
const a = join(root, "A");
const b = join(root, "B");
mkdirSync(a, { recursive: true });
mkdirSync(b, { recursive: true });
process.env.PI_TEST_AMBIENT = "ambient";
process.env.PI_TEST_SEAT = "host";
const config = (cwd, name) => ({ cwd, env: { PI_TEST_SEAT: name, PATH: process.env.PATH }, shell: { shell, args: ["-c"] } });
// Legacy functions are the baseline negative control. They share command results and ambient context.
const make = resolver.createScopedConfigValueResolver ?? ((options) => ({
 resolve: (s) => resolver.resolveConfigValue(s, options.env),
 resolveUncached: (s) => resolver.resolveConfigValueUncached(s, options.env),
 clear: (s) => s === undefined ? resolver.clearConfigValueCache() : resolver.clearConfigValueCacheEntry(s),
}));
const A = make(config(a, "A"));
const B = make(config(b, "B"));
test("explicit environment and same command isolated across seats", () => {
 const cmd = '!printf "%s" "$PI_TEST_SEAT"';
 assert.equal(A.resolve("$PI_TEST_SEAT"), "A");
 assert.equal(B.resolve("$PI_TEST_SEAT"), "B");
 assert.equal(A.resolve(cmd), "A");
 assert.equal(B.resolve(cmd), "B");
 assert.equal(A.resolve(cmd), "A");
});
test("ambient host variables and prototype names never resolve", () => {
 assert.equal(A.resolve("$PI_TEST_AMBIENT"), undefined);
 assert.equal(B.resolve('$PI_TEST_AMBIENT-$PI_TEST_SEAT'), undefined);
 assert.equal(A.resolve('$toString'), undefined);
 assert.equal(A.resolve('!printf "%s" "$PI_TEST_AMBIENT"'), undefined);
});
test("same command resolves different cwd without process chdir", () => {
 assert.equal(A.resolve("!pwd -P"), a);
 assert.equal(B.resolve("!pwd -P"), b);
 assert.equal(process.cwd(), originalCwd);
});
test("one cache per seat, invalidation is local and uncached reads stay uncached", () => {
 for(const cwd of [a,b]) writeFileSync(join(cwd,"marker"),"first");
 const cmd="!cat marker";
 assert.equal(A.resolve(cmd),"first");
 assert.equal(B.resolve(cmd),"first");
 writeFileSync(join(a,"marker"),"A2");
 writeFileSync(join(b,"marker"),"B2");
 assert.equal(A.resolve(cmd),"first");
 assert.equal(B.resolve(cmd),"first");
 A.clear(cmd);
 assert.equal(A.resolve(cmd),"A2");
 assert.equal(B.resolve(cmd),"first");
 assert.equal(B.resolveUncached(cmd),"B2");
 assert.equal(B.resolve(cmd),"first");
 B.clear();
 assert.equal(B.resolve(cmd),"B2");
});
test("failed command cached only for its owning seat", () => {
 const cmd="!cat missing-until-later";
 writeFileSync(join(b,"missing-until-later"),"B-only");
 assert.equal(A.resolve(cmd),undefined);
 assert.equal(B.resolve(cmd),"B-only");
 writeFileSync(join(a,"missing-until-later"),"A-now");
 assert.equal(A.resolve(cmd),undefined);
 A.clear(cmd);
 assert.equal(A.resolve(cmd),"A-now");
});
test("caller input mutation does not change scope; new resolver uses new identity", () => {
 const opts=config(a,"original");
 const initial=make(opts);
 opts.env.PI_TEST_SEAT="changed";
 opts.cwd=b;
 opts.shell.args[0]="-s";
 assert.equal(initial.resolve("$PI_TEST_SEAT"),"original");
 assert.equal(initial.resolve('!printf "%s" "$PI_TEST_SEAT"'),"original");
 assert.equal(initial.resolve("!pwd -P"),a);
 const replacement=make(config(b,"replacement"));
 assert.equal(replacement.resolve("$PI_TEST_SEAT"),"replacement");
 assert.equal(replacement.resolve("!pwd -P"),b);
});
test("blank values and literal escape behavior", () => {
 const seat=make({...config(a,"A"),env:{...config(a,"A").env,PI_TEST_EMPTY:""}});
 assert.equal(seat.resolve("$PI_TEST_EMPTY"),undefined);
 assert.equal(seat.resolve("$$PI_TEST_SEAT"),"$PI_TEST_SEAT");
 assert.equal(seat.resolve("$!literal-$PI_TEST_SEAT"),"!literal-A");
 assert.equal(seat.resolve("prefix-$PI_TEST_SEAT-suffix"),"prefix-A-suffix");
});
test("explicit stdin shell transport and invalid relative paths", () => {
 const seat=make({...config(a,"stdin"),shell:{shell,args:["-s"],commandTransport:"stdin"}});
 assert.equal(seat.resolve('!printf "%s" "$PI_TEST_SEAT"'),"stdin");
 assert.throws(()=>make({...config("relative","bad")}),/absolute cwd and shell/);
 assert.throws(()=>make({...config(a,"bad"),shell:{shell:"sh",args:["-c"]}}),/absolute cwd and shell/);
});
test("eight concurrently scheduled synthetic seats retain separate identity", async () => {
 const seats=Array.from({length:8},(_,n)=>make(config(n%2?a:b,"seat-"+n)));
 const values=await Promise.all(seats.map(async(s,n)=>{
  await new Promise(r=>setImmediate(r));
  return [s.resolve('!printf "%s" "$PI_TEST_SEAT"'),s.resolve("$PI_TEST_SEAT"),n];
 }));
 for(const [cmd,env,n] of values){ assert.equal(cmd,"seat-"+n); assert.equal(env,"seat-"+n); }
 assert.equal(process.cwd(),originalCwd);
 assert.equal(process.env.PI_TEST_SEAT,"host");
});
