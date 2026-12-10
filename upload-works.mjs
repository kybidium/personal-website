// Upload every .mp4 in a folder (plus a poster frame each) to the /works R2 bucket via the worker.
//
//   TOKEN=$(openssl rand -hex 32)
//   echo $TOKEN | npx wrangler secret put UPLOAD_TOKEN
//   UPLOAD_TOKEN=$TOKEN node upload-works.mjs ~/Documents
//   npx wrangler secret delete UPLOAD_TOKEN      # turns the upload endpoint off again
//
// Needs ffmpeg/ffprobe for durations and posters. Skips videos already in the bucket at the same size.
import { execFileSync } from "node:child_process";
import { open, readdir, stat, readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert";

const BASE = process.env.WORKS_URL || "https://luisojeda.org/works/_upload";
const TOKEN = process.env.UPLOAD_TOKEN;
const DIR = process.argv[2];
const PART = 50 * 1024 * 1024; // must stay under the Workers 100MB request-body limit
const CONCURRENCY = 4;
assert(TOKEN, "set UPLOAD_TOKEN");
assert(DIR, "usage: node upload-works.mjs <folder>");

async function call(params, body, meta) {
  const qs = new URLSearchParams(params).toString();
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(`${BASE}?${qs}`, {
        method: body === undefined ? "POST" : "PUT",
        headers: { "x-upload-token": TOKEN, ...(meta ? { "x-meta": JSON.stringify(meta) } : {}) },
        body,
      });
    } catch (e) {
      // Network drop (EPIPE, reset): retry.
      if (attempt >= 6) throw e;
      console.log(`  retry ${params.action} ${params.key} ${params.part ?? ""}: ${e.cause?.code || e.message}`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
      continue;
    }
    if (res.ok) return res.json();
    const text = await res.text();
    if (attempt >= 6 || res.status < 500) throw new Error(`${res.status} ${params.action} ${params.key}: ${text}`);
    await new Promise((r) => setTimeout(r, 3000 * attempt));
  }
}

async function uploadFile(path, key, meta) {
  const { size } = await stat(path);
  if (size <= PART) return call({ action: "put", key }, await readFile(path), meta);

  const { uploadId } = await call({ action: "create", key }, undefined, meta);
  const fh = await open(path);
  const n = Math.ceil(size / PART);
  const parts = [];
  let next = 1;
  try {
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (next <= n) {
          const part = next++;
          const len = Math.min(PART, size - (part - 1) * PART);
          const buf = Buffer.alloc(len);
          await fh.read(buf, 0, len, (part - 1) * PART);
          parts.push(await call({ action: "part", key, uploadId, part }, buf));
          process.stdout.write(`  ${key} part ${part}/${n}\n`);
        }
      }),
    );
    parts.sort((a, b) => a.partNumber - b.partNumber);
    const done = await call({ action: "complete", key, uploadId }, JSON.stringify(parts));
    assert.equal(done.size, size, `size mismatch for ${key}`);
  } catch (e) {
    await call({ action: "abort", key, uploadId }).catch(() => {});
    throw e;
  } finally {
    await fh.close();
  }
}

const tmp = await mkdtemp(join(tmpdir(), "works-"));
const files = (await readdir(DIR)).filter((f) => f.toLowerCase().endsWith(".mp4")).sort();
console.log(`${files.length} videos in ${DIR}`);

for (const file of files) {
  const path = join(DIR, file);
  const title = file.replace(/\.mp4$/i, "");
  const { size, mtime } = await stat(path);
  const duration = Number(
    execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]).toString(),
  );
  assert(duration > 0, `no duration for ${file}`);

  const head = await fetch(`https://luisojeda.org/works/v/${encodeURIComponent(file)}`, {
    method: "HEAD",
    headers: { cookie: `works=${process.env.WORKS_COOKIE || ""}` },
  });
  if (head.ok && Number(head.headers.get("content-length")) === size) {
    console.log(`skip ${file} (already uploaded)`);
    continue;
  }

  console.log(`${file} (${(size / 1e6).toFixed(0)} MB)`);
  const poster = join(tmp, `${title}.jpg`);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(duration * 0.2), "-i", path, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", poster]);
  await uploadFile(poster, `posters/${title}.jpg`, {});
  await uploadFile(path, `videos/${file}`, { title, duration: duration.toFixed(2), date: mtime.toISOString() });
}
console.log("done");
