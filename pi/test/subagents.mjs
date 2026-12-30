// pi-subagents gives each child its own directory and names every session file `session.jsonl`.
// Each child must get an id and a turns file of its own, however it is converted.
//
// Usage: subagents.mjs <work-dir>, an absolute path; exits 1 at the first case that fails.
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

// Growing from before its header is whole, a child converts as it does whole: skipped until it has
// its id, then into its own turns file and no other.
const [file] = files, whole = readFileSync(file);
const attempt = (converter, to) => {
  try {
    const out = converter(file, join(work, to));
    return [basename(out), readFileSync(out, "utf8")];
  } catch (error) {
    return error.message;
  }
};
for (let end = 0; end <= whole.length; end++) {
  writeFileSync(file, whole.subarray(0, end));
  assert.deepEqual(attempt(convertLive, "live"), attempt(convert, "full"), `${end} bytes in`);
}
for (const to of ["live", "full"]) {
  assert.deepEqual(readdirSync(join(work, to)), ["session_" + ids[0] + ".funes.jsonl"]);
}

// Named from inside its own directory, a child has the same id.
process.chdir(dirname(file));
assert.equal(basename(convert("session.jsonl", spool)), "session_" + ids[0] + ".funes.jsonl");

// pi writes no header without an id, or with one that is not a plain name. Such a child is skipped,
// and the others are still converted.
for (const id of [undefined, "../../other"]) {
  writeFileSync(file, header(id) + "\n" + turn("odd"));
  assert.throws(() => convert(file, spool), /no session id/);
  assert.deepEqual(convertTree(root, spool), [join(spool, "session_" + ids[1] + ".funes.jsonl")]);
}

// Any other session beside a child keeps its stem.
const ordinary = join(dirname(file), "2026-12-01_" + ids[0] + ".jsonl");
writeFileSync(ordinary, header(ids[0]) + "\n" + turn("normal"));
assert.equal(lines(convert(ordinary, spool))[0].session_id, basename(ordinary, ".jsonl"));
