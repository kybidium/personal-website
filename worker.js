// Everything except /works* is served straight from dist/ (see run_worker_first in wrangler.jsonc).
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
