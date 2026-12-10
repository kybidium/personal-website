// Everything except /works* and /admin/api/* is served straight from dist/ (see run_worker_first in wrangler.jsonc).
// /works is a password-gated video library backed by the private R2 bucket `luisojeda-works`:
//   videos/<file>.mp4   the videos (customMetadata: title, duration, date)
//   posters/<title>.jpg poster frames
// Secrets: WORKS_PASSWORD (the gate). UPLOAD_TOKEN only exists while running upload-works.mjs;
// without it the upload endpoint 404s.

const COOKIE = "works";
const MONTH = 60 * 60 * 24 * 30;

export default {
  async fetch(req, env) {
    console.assert(env.WORKS, "R2 binding WORKS missing");
    if (!env.WORKS_PASSWORD) throw new Error("WORKS_PASSWORD secret is not set");
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);

    if (path.startsWith("/admin/api/")) return adminApi(req, env, path);

    if (path.startsWith("/works/_upload")) return upload(req, env, url);

    if (path === "/works" || path === "/works/") {
      if (req.method === "POST") return login(req, env);
      if (!(await authed(req, env))) return html(gatePage(false), 401);
      return html(await libraryPage(env));
    }

    if (path === "/works/logout") {
      return new Response(null, {
        status: 303,
        headers: { location: "/works", "set-cookie": `${COOKIE}=; Path=/works; Max-Age=0` },
      });
    }

    const m = path.match(/^\/works\/(v|p)\/(.+)$/);
    if (m && (req.method === "GET" || req.method === "HEAD")) {
      if (!(await authed(req, env))) return new Response("Unauthorized", { status: 401 });
      return serveObject(req, env, (m[1] === "v" ? "videos/" : "posters/") + m[2]);
    }

    return new Response("Not found", { status: 404 });
  },
};

// ---- auth -------------------------------------------------------------------

async function token(env) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.WORKS_PASSWORD),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("works-v1"));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function authed(req, env) {
  const cookie = req.headers.get("cookie") || "";
  const got = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]+)`))?.[1];
  return !!got && safeEqual(got, await token(env));
}

async function login(req, env) {
  const form = await req.formData();
  const pw = String(form.get("password") || "");
  if (!safeEqual(pw, env.WORKS_PASSWORD)) return html(gatePage(true), 401);
  return new Response(null, {
    status: 303,
    headers: {
      location: "/works",
      "set-cookie": `${COOKIE}=${await token(env)}; Path=/works; Max-Age=${MONTH}; HttpOnly; Secure; SameSite=Lax`,
    },
  });
}

// ---- /admin/api: write blog posts from the browser ---------------------------
// Posts live in git (src/content/blog/<slug>.md). Saving commits to GitHub through the
// contents API; the push triggers Cloudflare's build, so changes go live in about a minute.
// Secrets: ADMIN_PASSWORD (login), GITHUB_TOKEN (fine-grained PAT, this repo, Contents: write).

const ADMIN_COOKIE = "admin";
const BLOG_PATH = "src/content/blog";

async function adminToken(env) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.ADMIN_PASSWORD),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("admin-v1"));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function adminAuthed(req, env) {
  const cookie = req.headers.get("cookie") || "";
  const got = cookie.match(new RegExp(`(?:^|;\\s*)${ADMIN_COOKIE}=([0-9a-f]+)`))?.[1];
  return !!got && safeEqual(got, await adminToken(env));
}

const jsonError = (status, error) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

async function adminApi(req, env, path) {
  if (!env.ADMIN_PASSWORD || !env.GITHUB_TOKEN) {
    return jsonError(503, "Writing isn't set up yet: the ADMIN_PASSWORD and GITHUB_TOKEN secrets are missing.");
  }
  // Writes must be same-origin JSON, so a form or link on another site can't trigger them.
  if (req.method !== "GET") {
    const origin = req.headers.get("origin");
    if (origin && origin !== new URL(req.url).origin) return jsonError(403, "Cross-origin request refused");
    if (!(req.headers.get("content-type") || "").startsWith("application/json")) {
      return jsonError(415, "Expected JSON");
    }
  }

  if (path === "/admin/api/login" && req.method === "POST") {
    const { password } = await req.json();
    if (!safeEqual(String(password || ""), env.ADMIN_PASSWORD)) return jsonError(401, "Wrong password.");
    return Response.json({ ok: true }, {
      headers: { "set-cookie": `${ADMIN_COOKIE}=${await adminToken(env)}; Path=/admin; Max-Age=${MONTH}; HttpOnly; Secure; SameSite=Strict` },
    });
  }
  if (path === "/admin/api/logout" && req.method === "POST") {
    return Response.json({ ok: true }, { headers: { "set-cookie": `${ADMIN_COOKIE}=; Path=/admin; Max-Age=0` } });
  }

  if (!(await adminAuthed(req, env))) return jsonError(401, "Not logged in");

  if (path === "/admin/api/posts" && req.method === "GET") {
    const res = await github(env, `contents/${BLOG_PATH}`);
    if (res.status === 404) return Response.json([]);
    const files = (await res.json()).filter((f) => f.type === "file" && f.name.endsWith(".md"));
    const posts = await Promise.all(
      files.map(async (f) => {
        const text = await (await github(env, `contents/${f.path}`, { raw: true })).text();
        const fm = frontmatter(text);
        return { slug: f.name.slice(0, -3), title: fm.title || f.name, date: fm.date || "", draft: fm.draft === "true" };
      }),
    );
    return Response.json(posts.sort((a, b) => b.date.localeCompare(a.date)), { headers: { "cache-control": "no-store" } });
  }

  const m = path.match(/^\/admin\/api\/posts\/([a-z0-9][a-z0-9-]{0,79})$/);
  if (!m) return jsonError(404, "Not found");
  const file = `${BLOG_PATH}/${m[1]}.md`;

  if (req.method === "GET") {
    const res = await github(env, `contents/${file}`);
    if (res.status === 404) return jsonError(404, "No such post");
    const meta = await res.json();
    const bytes = Uint8Array.from(atob(meta.content.replace(/\n/g, "")), (c) => c.charCodeAt(0));
    return Response.json({ content: new TextDecoder().decode(bytes), sha: meta.sha }, { headers: { "cache-control": "no-store" } });
  }
  if (req.method === "PUT") {
    const { content, sha } = await req.json();
    if (typeof content !== "string" || !content.startsWith("---\n")) return jsonError(400, "Post must start with frontmatter");
    let bin = "";
    for (const b of new TextEncoder().encode(content)) bin += String.fromCharCode(b);
    const res = await github(env, `contents/${file}`, {
      method: "PUT",
      body: { message: `${sha ? "Update" : "Add"} post: ${m[1]}`, content: btoa(bin), ...(sha ? { sha } : {}) },
    });
    // 409/422: someone else changed the file since it was opened, or it already exists.
    if (res.status === 409 || res.status === 422) return jsonError(409, "This post changed elsewhere (or already exists). Reload it before saving.");
    return Response.json({ sha: (await res.json()).content.sha });
  }
  if (req.method === "DELETE") {
    const { sha } = await req.json();
    if (!sha) return jsonError(400, "Missing sha");
    await github(env, `contents/${file}`, { method: "DELETE", body: { message: `Delete post: ${m[1]}`, sha } });
    return Response.json({ ok: true });
  }
  return jsonError(405, "Method not allowed");
}

// Calls the GitHub REST API for this repo. Throws on unexpected errors so they show up in logs.
async function github(env, endpoint, { method = "GET", body, raw = false } = {}) {
  const repo = env.GITHUB_REPO || "kybidium/personal-website";
  const branch = env.GITHUB_BRANCH || "main";
  const url = `https://api.github.com/repos/${repo}/${endpoint}` + (method === "GET" ? `?ref=${branch}` : "");
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "user-agent": "luisojeda-admin",
      "x-github-api-version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify({ ...body, branch }) : undefined,
  });
  if (!res.ok && ![404, 409, 422].includes(res.status)) {
    throw new Error(`GitHub ${method} ${endpoint} -> ${res.status}: ${await res.text()}`);
  }
  return res;
}

// Reads simple `key: value` frontmatter (what the editors write); quotes are stripped.
function frontmatter(text) {
  const block = text.match(/^---\n([\s\S]*?)\n---/)?.[1] || "";
  const out = {};
  for (const line of block.split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');
  }
  return out;
}

// ---- R2 ---------------------------------------------------------------------

async function serveObject(req, env, key) {
  const obj = await env.WORKS.get(key, { range: req.headers, onlyIf: req.headers });
  if (obj === null) return new Response("Not found", { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "private, max-age=86400");

  if (!("body" in obj)) return new Response(null, { status: 304, headers });

  const hasRange = req.headers.has("range") && obj.range;
  if (!hasRange) {
    headers.set("content-length", String(obj.size));
    return new Response(req.method === "HEAD" ? null : obj.body, { headers });
  }

  let { offset, length, suffix } = obj.range;
  if (suffix !== undefined) {
    offset = obj.size - suffix;
    length = suffix;
  }
  offset ??= 0;
  length ??= obj.size - offset;
  headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
  headers.set("content-length", String(length));
  return new Response(req.method === "HEAD" ? null : obj.body, { status: 206, headers });
}

async function listVideos(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.WORKS.list({ prefix: "videos/", cursor, include: ["customMetadata"] });
    out.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out
    .map((o) => {
      const file = o.key.slice("videos/".length);
      const meta = o.customMetadata || {};
      return {
        file,
        title: meta.title || file.replace(/\.mp4$/i, ""),
        duration: Number(meta.duration || 0),
        date: meta.date || o.uploaded.toISOString(),
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

// Temporary bulk-upload endpoint used by upload-works.mjs (supports multipart for files >100MB).
async function upload(req, env, url) {
  if (!env.UPLOAD_TOKEN) return new Response("Not found", { status: 404 });
  if (!safeEqual(req.headers.get("x-upload-token") || "", env.UPLOAD_TOKEN)) {
    return new Response("Forbidden", { status: 403 });
  }
  const key = url.searchParams.get("key");
  if (!key || !/^(videos|posters)\//.test(key)) return new Response("bad key", { status: 400 });
  const action = url.searchParams.get("action");
  const meta = JSON.parse(req.headers.get("x-meta") || "{}");
  const httpMetadata = { contentType: key.endsWith(".jpg") ? "image/jpeg" : "video/mp4" };

  if (action === "put") {
    await env.WORKS.put(key, req.body, { httpMetadata, customMetadata: meta });
    return Response.json({ ok: true });
  }
  if (action === "create") {
    const mpu = await env.WORKS.createMultipartUpload(key, { httpMetadata, customMetadata: meta });
    return Response.json({ uploadId: mpu.uploadId });
  }
  const uploadId = url.searchParams.get("uploadId");
  if (!uploadId) return new Response("missing uploadId", { status: 400 });
  const mpu = env.WORKS.resumeMultipartUpload(key, uploadId);
  if (action === "part") {
    const part = await mpu.uploadPart(Number(url.searchParams.get("part")), req.body);
    return Response.json(part);
  }
  if (action === "complete") {
    const obj = await mpu.complete(await req.json());
    return Response.json({ size: obj.size });
  }
  if (action === "abort") {
    await mpu.abort();
    return Response.json({ ok: true });
  }
  return new Response("bad action", { status: 400 });
}

// ---- pages ------------------------------------------------------------------

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const fmtDuration = (s) => {
  s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

function shell(title, body) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🌿</text></svg>">
<title>${esc(title)}</title>
<style>
:root{--bg:#f5f4ec;--bg-raised:#fbfaf5;--ink:#232d1f;--ink-soft:#5c6653;--green:#35682d;--green-deep:#274d21;--line:#d8dcc9;--serif:"Fraunces",Georgia,serif;--sans:"Inter",system-ui,sans-serif}
*{margin:0;box-sizing:border-box}
body{font-family:var(--sans);background:var(--bg);color:var(--ink);line-height:1.6;min-height:100vh}
h1,h2{font-family:var(--serif);font-weight:500;line-height:1.2;color:var(--green-deep)}
a{color:var(--green)}
.page{max-width:72rem;margin:0 auto;padding:1.5rem 1.25rem 3rem}
.top{display:flex;align-items:center;justify-content:space-between;padding:.75rem 0 2rem;gap:1rem}
.wordmark{font-family:var(--serif);font-size:1.15rem;font-weight:600;color:var(--green-deep);text-decoration:none}
.top a.small{font-size:.9rem;color:var(--ink-soft);text-decoration:none}
h1{font-size:2.2rem;margin-bottom:.4rem}
.lede{color:var(--ink-soft);margin-bottom:2rem}
.gate{max-width:22rem;margin:12vh auto 0;text-align:center}
.gate form{display:flex;gap:.5rem;margin-top:1.25rem}
.gate input{flex:1;font:inherit;padding:.6rem .8rem;border:1px solid var(--line);border-radius:.5rem;background:var(--bg-raised);color:var(--ink);min-width:0}
.gate input:focus{outline:2px solid var(--green);outline-offset:1px}
button{font:inherit;font-weight:500;padding:.6rem 1rem;border:0;border-radius:.5rem;background:var(--green);color:#fff;cursor:pointer}
button:hover{background:var(--green-deep)}
.err{color:#9b2c2c;margin-top:.75rem;font-size:.9rem}
.grid{list-style:none;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,20rem),1fr));gap:1.25rem}
.card{background:var(--bg-raised);border:1px solid var(--line);border-radius:.75rem;overflow:hidden}
.card video{display:block;width:100%;aspect-ratio:16/9;background:#111;object-fit:contain}
.meta{display:flex;justify-content:space-between;align-items:baseline;gap:.75rem;padding:.7rem .9rem}
.meta h2{font-size:1.02rem;overflow-wrap:anywhere}
.meta span{font-size:.8rem;color:var(--ink-soft);white-space:nowrap;font-variant-numeric:tabular-nums}
</style></head><body><div class="page">${body}</div></body></html>`;
}

function gatePage(wrong) {
  return shell(
    "Works",
    `<div class="gate">
  <h1>Works</h1>
  <p class="lede" style="margin:0">This page is private.</p>
  <form method="post" action="/works">
    <input type="password" name="password" placeholder="Password" aria-label="Password" autofocus required>
    <button type="submit">Enter</button>
  </form>
  ${wrong ? `<p class="err" role="alert">Wrong password.</p>` : ""}
</div>`,
  );
}

async function libraryPage(env) {
  const videos = await listVideos(env);
  const cards = videos
    .map((v) => {
      const src = `/works/v/${encodeURIComponent(v.file)}`;
      const poster = `/works/p/${encodeURIComponent(v.title + ".jpg")}`;
      return `<li class="card">
  <video controls preload="none" playsinline poster="${esc(poster)}" src="${esc(src)}"></video>
  <div class="meta"><h2>${esc(v.title)}</h2><span>${v.duration ? fmtDuration(v.duration) : ""}</span></div>
</li>`;
    })
    .join("\n");
  return shell(
    "Works — Luis Ojeda",
    `<div class="top"><a class="wordmark" href="/">Luis Ojeda</a><a class="small" href="/works/logout">Lock</a></div>
<h1>Works</h1>
<p class="lede">${videos.length} videos</p>
<ul class="grid">${cards}</ul>
<script>
  // Only one video plays at a time.
  document.addEventListener("play", (e) => {
    for (const v of document.querySelectorAll("video")) if (v !== e.target) v.pause();
  }, true);
</script>`,
  );
}
