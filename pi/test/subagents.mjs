// pi-subagents stores distinct children under separate run directories, all named session.jsonl.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { convert, convertLive, convertTree } from "../convert.mjs";

const [work] = process.argv.slice(2);
const root = join(work, "store");
const spool = join(work, "spool");
const ids = ["11111111-1111-7111-8111-111111111111", "22222222-2222-7222-8222-222222222222"];
const header = (id) => JSON.stringify({ type: "session", version: 3, id });
const turn = (text) => JSON.stringify({ type: "message", id: "u", message: { role: "user", content: [{ type: "text", text }] } });
const lines = (file) => readFileSync(file, "utf8").trimEnd().split("\n").map((s) => JSON.parse(s));
const files = ids.map((id, i) => {
  const file = join(root, String(i), "run-0", "session.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, header(id) + "\n" + turn(String(i)) + "\n");
  return file;
});

const outputs = convertTree(root, spool);
assert.equal(new Set(outputs).size, 2, "two children must not overwrite each other's spool file");
for (const [i, file] of files.entries()) {
  const id = "session_" + ids[i];
  const out = join(spool, id + ".funes.jsonl");
  assert.deepEqual(lines(out).map(t => [t.session_id, t.seq, t.blocks[0].text]), [[id, 0, String(i)]]);
  assert.equal(convertLive(file, spool), out);
  appendFileSync(file, turn("more"));
  assert.equal(convertLive(file, spool), out);
  assert.deepEqual(lines(out).map(t => [t.session_id, t.seq]), [[id, 0], [id, 1]]);
  const explicit = join(work, "explicit.funes.jsonl");
  assert.equal(convert(file, explicit), explicit);
  assert.deepEqual(readFileSync(out), readFileSync(explicit));
}

// A partially written header is not a second, shared spool entry. The header without its newline
// already names the session; the next append must agree with a whole conversion.
const file = files[0], live = join(work, "growing"), h = header(ids[0]);
writeFileSync(file, h.slice(0, -1));
assert.throws(() => convertLive(file, live), /header/i);
appendFileSync(file, "}");
const out = convertLive(file, live);
assert.equal(basename(out), "session_" + ids[0] + ".funes.jsonl");
appendFileSync(file, "\n" + turn("complete"));
assert.equal(convertLive(file, live), out);
assert.deepEqual(readFileSync(out), readFileSync(convert(file, join(work, "whole"))));
assert.deepEqual(readdirSync(live), [basename(out)]);

// No invalid header may choose an output path or collapse into the shared legacy "session" key.
for (const id of [undefined, "../../other"]) {
  writeFileSync(file, header(id) + "\n" + turn("malformed"));
  const fallback = convert(file, live);
  assert.equal(dirname(fallback), live);
  assert.match(basename(fallback), /^session_path_[a-f0-9]{64}\.funes\.jsonl$/);
  assert.equal(convertLive(file, live), fallback);
  assert.equal(lines(fallback)[0].session_id + ".funes.jsonl", basename(fallback));
  writeFileSync(files[1], header(id) + "\n" + turn("another malformed child"));
  assert.notEqual(convert(files[1], live), fallback);
}
const ordinary = join(dirname(file), "2026-12-01_" + ids[0] + ".jsonl");
writeFileSync(ordinary, h + "\n" + turn("normal"));
assert.equal(lines(convert(ordinary, spool))[0].session_id, basename(ordinary, ".jsonl"));

// A child written without a header still has a private, stable identity; it cannot steal another
// child's turns. A header arriving late contributes its cwd but must not duplicate indexed turns.
writeFileSync(file, turn("headerless") + "\n");
const noHeader = convertLive(file, live);
appendFileSync(file, header(ids[0]) + "\n" + turn("later"));
assert.equal(convertLive(file, live), noHeader);
assert.equal(convert(file, live), noHeader);
assert.deepEqual(lines(noHeader).map(t => t.seq), [0, 1]);
