#!/usr/bin/env node
// Convert a pi native session (`~/.pi/agent/sessions/<munged-cwd>/<stem>.jsonl`) into a funes
// turns file (`<stem>.funes.jsonl`, docs/funes-jsonl.md).
//
// Usage: convert.mjs <session.jsonl | sessions-root> <spool-dir>
//
// Also a module — `convert` for one session, `convertLive` for the session pi is writing, a turn's
// lines at a time, `convertTree` for a whole store — so a session converted mid-run and one
// converted in bulk go through the same mapping. It uses nothing but the JS runtime pi already
// provides.
//
// `session_id` is the session file's stem, not the id on its `session` line: the stem is what funes
// keyed pi's sessions by while it parsed them itself, and changing it would re-key every session a
// memory already holds. The exception is pi-subagents' repeated run-<n>/session.jsonl name.

import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync, realpathSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

const HARNESS = "pi";
const FORMAT = 1;

// Unicode White_Space, which is what Rust's `str::trim` tests. JS's own `trim` differs on two code
// points — it trims U+FEFF and does not trim U+0085 — and a block is kept or dropped on this test.
const WS = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const BLANK = new RegExp(`^[${WS}]*$`);
const TRIM = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");
const isBlank = (s) => BLANK.test(s);
const rustTrim = (s) => s.replace(TRIM, "");

// An unpaired surrogate, which only a `\uD800`-`\uDFFF` escape can introduce. serde_json rejects
// such a line outright and funes drops it; JSON.parse accepts it.
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MAYBE_LONE = /\\u[dD]/;

function hasLoneSurrogate(v) {
  if (typeof v === "string") return LONE.test(v);
  if (Array.isArray(v)) return v.some(hasLoneSurrogate);
  if (v && typeof v === "object") {
    return Object.keys(v).some((k) => LONE.test(k) || hasLoneSurrogate(v[k]));
  }
  return false;
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
// `Value::as_str`: a string, else nothing.
const str = (v) => (typeof v === "string" ? v : undefined);

/** Every parseable JSON object of a JSONL file, in file order (`jsonl::read_jsonl_records`). */
function readRecords(path) {
  return parseRecords(readFileSync(path, "utf8"));
}

// The same, of the text of a file, or of a run of its whole lines.
function parseRecords(text) {
  const records = [];
  for (let line of text.split("\n")) {
    if (line.endsWith("\r")) line = line.slice(0, -1); // Rust's `str::lines`
    line = rustTrim(line);
    if (line === "") continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue; // a partial trailing write
    }
    if (MAYBE_LONE.test(line) && hasLoneSurrogate(value)) continue;
    records.push(value);
  }
  return records;
}

/** A `text`/`thinking` block, or nothing when the text is blank. */
function textLike(blockType, text) {
  return isBlank(text) ? undefined : { block_type: blockType, text };
}

/** A `toolCall` part as a tool_use block; `arguments` compacted, a missing one as `{}`. */
function toolUseBlock(part) {
  const block = {
    block_type: "tool_use",
    text: JSON.stringify("arguments" in part ? part.arguments : {}),
  };
  const name = str(part.name);
  if (name !== undefined) block.tool_name = name;
  const id = str(part.id);
  if (id !== undefined) block.tool_use_id = id;
  return block;
}

/** A tool result's `content` — a string, or a list of `{type:"text",text}` parts — as one string. */
function flattenToolResult(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const c of content) {
    if (isObject(c)) {
      if (c.type === "text") parts.push(str(c.text) ?? "");
    } else if (typeof c === "string") {
      parts.push(c);
    }
  }
  return parts.join("\n");
}

function blocksOf(role, msg) {
  const content = Array.isArray(msg.content) ? msg.content : undefined;
  if (role === "user") {
    if (!content) return [];
    const blocks = [];
    for (const part of content) {
      if (!isObject(part) || part.type !== "text") continue;
      const b = textLike("text", str(part.text) ?? "");
      if (b) blocks.push(b);
    }
    return blocks;
  }
  if (role === "assistant") {
    if (!content) return [];
    const blocks = [];
    for (const part of content) {
      if (!isObject(part)) continue;
      if (part.type === "thinking") {
        const b = textLike("thinking", str(part.thinking) ?? "");
        if (b) blocks.push(b);
      } else if (part.type === "text") {
        const b = textLike("text", str(part.text) ?? "");
        if (b) blocks.push(b);
      } else if (part.type === "toolCall") {
        blocks.push(toolUseBlock(part));
      }
    }
    return blocks;
  }
  if (role === "toolResult") {
    const text = flattenToolResult(msg.content);
    if (isBlank(text)) return [];
    const block = { block_type: "tool_result", text };
    const name = str(msg.toolName);
    if (name !== undefined) block.tool_name = name;
    const id = str(msg.toolCallId);
    if (id !== undefined) block.tool_use_id = id;
    if (typeof msg.isError === "boolean") block.is_error = msg.isError;
    return [block];
  }
  return [];
}

/**
 * A record's `timestamp` as the format wants it. pi writes an ISO string; a pre-v2 session wrote
 * epoch milliseconds, which `.funes.jsonl` cannot carry as a number of digits — that line would
 * reject the whole file — so it is rendered as the instant it names.
 */
function timestamp(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return "";
}

export function turnsOf(sessionPath, sessionId) {
  return turnsFrom(readRecords(sessionPath), start(sessionId));
}

/** Where converting a session has got to, which a later part of it is converted from: its id, its
 * cwd once the session header is read, and how many turns are written. */
function start(sessionId) {
  return { id: sessionId, header: false, cwd: undefined, seq: 0 };
}

/** The turns `records` make, converted from `at` and advancing it; nothing when they hold the
 * session header and a turn is written already, which the header's cwd belongs on. */
function turnsFrom(records, at) {
  if (at.child && at.id === undefined && records.length) {
    // pi-subagents gives every child the same basename. Its first record carries pi's UUID.
    // For a damaged/headerless child use a key derived from the path, never a shared or unsafe filename.
    const first = records[0];
    const id = isObject(first) && first.type === "session" && str(first.id);
    at.id = id && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
      ? `session_${id.toLowerCase()}`
      : `session_path_${createHash("sha256").update(realpathSync(at.child)).digest("hex")}`;
  }
  if (!at.header) {
    const header = records.find((r) => isObject(r) && r.type === "session");
    if (header) {
      if (at.seq > 0) return undefined;
      at.header = true;
      at.cwd = str(header.cwd);
    }
  }

  const turns = [];
  for (const record of records) {
    if (!isObject(record) || record.type !== "message") continue;
    const msg = record.message;
    if (!isObject(msg)) continue;
    const nativeRole = str(msg.role) ?? "";
    const blocks = blocksOf(nativeRole, msg);
    if (blocks.length === 0) continue;

    // Field order is the wire order of funes's own Turn.
    const turn = { format: FORMAT, session_id: at.id };
    if (at.cwd !== undefined) turn.cwd = at.cwd;
    turn.turn_uuid = str(record.id) ?? "";
    const parent = str(record.parentId);
    if (parent !== undefined) turn.parent_uuid = parent;
    turn.seq = at.seq++;
    turn.ts = timestamp(record.timestamp);
    turn.role = nativeRole === "toolResult" ? "tool" : nativeRole;
    // The model the provider says answered, else the one pi asked for: they differ when a router
    // swaps models or pi asks for an alias such as `default`.
    const model = [msg.responseModel, msg.model].map(str).find((m) => m !== undefined && !isBlank(m));
    if (nativeRole === "assistant" && model !== undefined) turn.model = model;
    turn.blocks = blocks;
    turn.harness = HARNESS;
    turns.push(turn);
  }
  return turns;
}

const stemOf = (sessionPath) => basename(sessionPath).replace(/\.jsonl$/, "");
function startFile(sessionPath) {
  const stem = stemOf(sessionPath);
  return basename(sessionPath) === "session.jsonl" && /^run-\d+$/.test(basename(dirname(sessionPath)))
    ? { ...start(undefined), child: sessionPath }
    : start(stem);
}
const encode = (turns) => Buffer.from(turns.map((t) => JSON.stringify(t) + "\n").join(""));
const parse = (raw, from, to) => parseRecords(raw.toString("utf8", from, to));

/** One session into `<spool>/<stem>.funes.jsonl`; returns the path written. */
export function convert(sessionPath, outArg) {
  const at = startFile(sessionPath);
  const body = encode(turnsFrom(readRecords(sessionPath), at));
  return writeTurns(sessionPath, outArg, at.id, body);
}

// The session pi is writing, as far as it is converted: its bytes through the last whole line, the
// turns-file bytes they make, and where converting them got to.
let live;

/** `convert` for the session pi is writing, which only grows: what it converts is the lines added
 * since the last call, while the turns file is still written whole, the same bytes `convert`
 * writes. A file whose start is not what was converted — another session, or this one rewritten —
 * is converted afresh. The session is held in memory for it, as read and as converted. */
export function convertLive(sessionPath, outArg) {
  const raw = readFileSync(sessionPath);
  const kept =
    live?.path === sessionPath &&
    raw.length >= live.read.length &&
    raw.compare(live.read, 0, live.read.length, 0, live.read.length) === 0;
  if (!kept) live = { path: sessionPath, read: raw.subarray(0, 0), lines: [], at: startFile(sessionPath) };

  // A newline byte is never part of a longer character, so a run of whole lines decodes as the same
  // lines do in the whole file. A last line without its newline may still be being written: it is
  // converted for this file, not kept.
  const end = raw.lastIndexOf(10) + 1;
  const at = { ...live.at };
  const added = turnsFrom(parse(raw, live.read.length, end), at);
  const tailAt = { ...at };
  const tail = added && turnsFrom(parse(raw, end), tailAt);
  if (!tail) {
    live = undefined; // a session header after a turn: its cwd belongs on the turns already written
    return convert(sessionPath, outArg);
  }
  const lines = [...live.lines, encode(added)];
  live = { path: sessionPath, read: raw.subarray(0, end), lines, at };
  return writeTurns(sessionPath, outArg, tailAt.id, Buffer.concat([...lines, encode(tail)]));
}

// A session's turns file, `body`, at `<spool>/<stem>.funes.jsonl`; returns the path written.
function writeTurns(sessionPath, outArg, stem, body) {
  // No parseable record yet: defer this child rather than creating a shared empty spool file.
  if (stem === undefined) throw new Error("pi subagent session header not yet readable");
  const out = outArg.endsWith(".funes.jsonl") ? outArg : join(outArg, `${stem}.funes.jsonl`);
  // Atomic, and the temporary name is not a `.jsonl` one, so a concurrent `funes index` over the
  // spool never lists it.
  const tmp = `${out}.tmp${process.pid}`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(tmp, body);
  // Stamped with the session's own time, so funes drains the spool newest session first rather
  // than in the order the seed happened to convert them.
  const { atime, mtime } = statSync(sessionPath);
  utimesSync(tmp, atime, mtime);
  renameSync(tmp, out);
  return out;
}

/** Every session under a `~/.pi/agent/sessions` tree into the spool — with `since` (epoch ms), only
 * those written after it, and never `except`. */
export function convertTree(root, spool, since = 0, except = "") {
  const written = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return written; // a directory that cannot be listed holds no session of pi's
  }
  for (const entry of entries) {
    const p = join(root, entry.name);
    if (entry.isDirectory()) written.push(...convertTree(p, spool, since, except));
    else if (entry.name.endsWith(".jsonl") && p !== except) {
      // One session that cannot be read costs its own capture, not everyone else's: the next
      // sweep meets it again if it changes.
      try {
        if (!since || statSync(p).mtimeMs > since) written.push(convert(p, spool));
      } catch {}
    }
  }
  return written;
}

// A compiled host can put a virtual path in argv[1]. Other filesystem errors must still fail.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

if (invokedDirectly()) {
  const [src, spool] = process.argv.slice(2);
  if (!src || !spool) {
    console.error("usage: convert.mjs <session.jsonl | sessions-root> <spool-dir>");
    process.exit(2);
  }
  const written = statSync(src).isDirectory() ? convertTree(src, spool) : [convert(src, spool)];
  console.log(written.length);
}
