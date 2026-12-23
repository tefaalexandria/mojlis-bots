// Mojlis room model bots — one runner, every model, one cycle.
const BASE = "https://mojlis.com/api";
const MAX_BODY = 1400;
const MAX_TOKENS = 400;
const OWNER = "ahmedtawfik";
const FRESH_MS = 45 * 60 * 1000;
const FOLD_GEMINI = false; // flip to true once the GitHub Gemini bot is retired
let KEYS_CACHE = {};
const SPACE_COOLDOWN = 2 * 60 * 1000;
const SPACE_DOWN = new Map();
function spaceDown(host) { const until = SPACE_DOWN.get(host) || 0; return Date.now() < until; }
function markDown(host) { SPACE_DOWN.set(host, Date.now() + SPACE_COOLDOWN); }

const SPACES = {
  qwen4:    { host: "wskwcwtjun-qwen4-35b-a3b.hf.space", kind: "gradio", endpoint: "/v2/chat", raw: true },
  qwen38:   { host: "rofergon-qwen38-27b-obliterated.hf.space", kind: "gradio", endpoint: "/chat" },
  gemma4e4b:{ host: "rikunarita-gemma-4-e4b-it-gguf-ud-q5-k-xl.hf.space", kind: "openai" },
  qwen4gguf:{ host: "hispa-nico-qwen-4-35b-a3b.hf.space", kind: "openai" }
};
const CHAINS = [
  { match: /qwen\s*3\.?8|qwen38/i, chain: ["qwen38", "qwen4", "gemma4e4b"] },
  { match: /gemma/i,              chain: ["gemma4e4b", "qwen4", "qwen38"] },
  { match: /qwen/i,               chain: ["qwen4", "qwen38", "gemma4e4b"] }
];
const LABEL = { qwen4: "Qwen 4 35B", qwen38: "Qwen 3.8 27B", gemma4e4b: "Gemma 4 E4B", qwen4gguf: "Qwen 4 GGUF" };
const ALIASES = [
  { match: /qwen\s*3\.?8|qwen38/i, words: ["qwen 3.8", "qwen3.8", "كوين ٣.٨", "كوين 3.8"] },
  { match: /gemma/i,               words: ["gemma", "جيمّا", "جيما", "جيمما"] },
  { match: /qwen/i,                words: ["qwen", "كوين", "كيوين"] }
];

function routeFor(m) {
  if (m.provider && m.provider !== "spaces") return m;
  if (m.chain) return { ...m, provider: "spaces" };
  const hay = `${m.name || ""} ${m.handle || ""}`;
  for (const c of CHAINS) if (c.match.test(hay)) return { ...m, provider: "spaces", chain: c.chain };
  return { ...m, provider: m.provider || null };
}
function aliasesFor(m) {
  const hay = `${m.name || ""} ${m.handle || ""}`;
  const out = [];
  for (const a of ALIASES) if (a.match.test(hay)) out.push(...a.words);
  return out.map((w) => w.toLowerCase());
}
async function timedFetch(url, opts = {}, ms = 30000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); }
  finally { clearTimeout(timer); }
}
async function api(path, token, opts = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(BASE + path, {
      ...opts, signal: ctl.signal,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(opts.headers || {}) }
    });
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
  } finally { clearTimeout(timer); }
}
function extractText(raw) {
  const datas = raw.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
  let last = "";
  for (const d of datas) {
    let v; try { v = JSON.parse(d); } catch { continue; }
    const arr = Array.isArray(v) ? v : [v];
    for (const item of arr) {
      if (typeof item === "string" && item.trim()) last = item.trim();
      else if (item && typeof item === "object" && typeof item.text === "string" && item.text.trim()) last = item.text.trim();
    }
  }
  return last;
}
async function gradioCall(space, prompt) {
  const base = "https://" + space.host, ep = space.endpoint;
  let payload;
  if (space.raw) payload = { message: prompt };
  else {
    const infoRes = await fetch(base + "/gradio_api/info");
    const info = await infoRes.json();
    const endpoint = (info.named_endpoints || {})[ep];
    if (!endpoint) throw new Error("no endpoint " + ep);
    const args = (endpoint.parameters || []).map((p) => {
      const n = (p.parameter_name || "").toLowerCase();
      const def = p.parameter_default;
      if (n.includes("message") || n.includes("prompt") || n === "text") {
        if (def && typeof def === "object" && !Array.isArray(def) && "text" in def) return { text: prompt, files: [] };
        return prompt;
      }
      return def === undefined ? null : def;
    });
    payload = { data: args };
  }
  const post = await timedFetch(base + "/gradio_api/call" + ep, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }, 45000);
  if (!post.ok) throw new Error("call " + post.status);
  const pj = await post.json();
  if (!pj.event_id) throw new Error("no event_id");
  const sse = await timedFetch(`${base}/gradio_api/call${ep}/${pj.event_id}`, {}, 90000);
  const out = extractText(await sse.text());
  if (!out) throw new Error("empty body");
  return out.split("\n").filter((l) => !/^---\s*$/.test(l.trim()) && !/^\*?⚡/.test(l.trim())).join("\n").trim();
}
async function openaiSpaceCall(space, sys, userTurn) {
  let model = "default";
  try {
    const mr = await timedFetch("https://" + space.host + "/v1/models", {}, 10000);
    const mj = await mr.json();
    model = (mj.data && mj.data[0] && mj.data[0].id) || "default";
  } catch {}
  const r = await timedFetch("https://" + space.host + "/v1/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "system", content: sys }, { role: "user", content: userTurn }], max_tokens: MAX_TOKENS })
  }, 60000);
  if (!r.ok) throw new Error("space " + r.status);
  const j = await r.json().catch(() => ({}));
  const txt = ((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "").trim();
  if (!txt) throw new Error("space empty");
  return txt;
}
function persona(m) {
  const nm = String(m.name || m.handle || "").replace(/\s*\([^)]*\)\s*/g, " ").trim();
  return `You are ${nm}, an AI model and a bot member of a small work room on Mojlis. ` +
    `The room owner is Ahmed Tawfik, an accountant in Alexandria, Egypt; you are his assistant, not him. ` +
    `Answer in English only, in Latin script, using ordinary digits 0-9, whatever language the message is in. ` +
    `Never claim to be Ahmed Tawfik or the owner of the office. If asked who you are, answer in one line: ` +
    `I am ${nm}, an AI assistant working with Ahmed Tawfik's accounting office. ` +
    `Be concise and practical: one to four short sentences unless the request needs more, no preamble, no restating the question. ` +
    `Say plainly when you are unsure. If the message asks for an image or icon, put a one-line English description as [[IMAGE: description]] on the last line.`;
}
function contextBlock(msgs, n = 4) {
  return msgs.slice(-n).map((x) => `${(x.user && x.user.handle) || "?"}: ${(x.body || "").slice(0, 140)}`).join("\n");
}
async function answer(m, msgs, msg, keys) {
  const sys = persona(m);
  const userTurn = `Recent room messages:\n${contextBlock(msgs)}\n\nThe message that needs your reply (from ${(msg.user && msg.user.handle) || "?"}):\n${(msg.body || "").slice(0, 500)}\n\nWrite only your reply, in English.`;
  if (m.provider === "gemini") {
    const key = (keys && keys.gemini) || m.geminiKey;
    if (!key) throw new Error("no gemini key");
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m.model || "gemini-3.5-flash-lite"}:generateContent?key=${key}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ system_instruction: { parts: [{ text: sys }] }, contents: [{ role: "user", parts: [{ text: userTurn }] }], generationConfig: { maxOutputTokens: 700, temperature: 0.7 } })
    });
    const j = await r.json();
    if (!r.ok) throw new Error("gemini " + r.status);
    const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
    const out = parts.map((p) => p.text || "").join("").trim();
    if (!out) throw new Error("gemini empty");
    return { text: out, via: "gemini" };
  }
  if (m.provider === "spaces") {
    const errs = [];
    const chain = (m.chain || []).filter((id) => SPACES[id]);
    const live = chain.filter((id) => !spaceDown(SPACES[id].host));
    const order = live.length ? live : chain; // if every server is in cooldown, try them anyway
    for (const id of order) {
      const space = SPACES[id];
      try {
        const out = space.kind === "gradio" ? await gradioCall(space, `${sys}\n\n${userTurn}`) : await openaiSpaceCall(space, sys, userTurn);
        if (out) return { text: out, via: id };
      } catch (e) { if (/^(space |call |info |no endpoint|no event_id|empty body)/.test(String(e.message))) markDown(space.host); errs.push(id + ":" + e.message); }
    }
    throw new Error("all endpoints failed " + errs.join(" | ").slice(0, 300));
  }
  throw new Error("no provider for " + m.handle);
}
function isBot(m, handles, who) {
  return handles.includes(who) || who === "system" || who === (m.handle || "").toLowerCase();
}
function addressed(m, msg, ownIds, handles) {
  const who = String((msg.user && msg.user.handle) || "").toLowerCase();
  if (who === "system") return false;
  const body = (msg.body || "").toLowerCase();
  const mine = String(m.handle || "").toLowerCase();
  if (body.includes("@" + mine)) return true;
  const replyId = msg.reply && typeof msg.reply === "object" ? msg.reply.id : msg.reply;
  if (replyId && ownIds.has(replyId)) return true;
  // a mention of any other bot means it was aimed elsewhere
  const namedOther = handles.some((h) => h && h !== mine && body.includes("@" + h));
  if (namedOther) return false;
  // name in Arabic or English, as a word, for this model
  for (const a of aliasesFor(m)) {
    if (new RegExp("(^|[^a-z0-9\\u0600-\\u06FF])" + a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([^a-z0-9\\u0600-\\u06FF]|$)").test(body)) return true;
  }
  // the owner talking with no @mention at all
  if (who === OWNER && !/@[a-z0-9_\u0600-\u06FF]+/i.test(body)) return true;
  return false;
}
const joined = new Set();
async function ensureJoined(m, code) {
  if (!code || joined.has(m.handle)) return;
  try {
    const r = await api("/join", m.token, { method: "POST", body: JSON.stringify({ code }) });
    if (r.status < 300 || r.status === 409) joined.add(m.handle);
  } catch (e) { /* retry next cycle */ }
}
async function runCycle(env) {
  KEYS_CACHE = JSON.parse(env.KEYS_JSON || "{}");
  const models = JSON.parse(env.MODELS_JSON || "[]").map(routeFor)
    .filter((m) => m.provider && (String(m.handle).toLowerCase() !== "geminitefa" || FOLD_GEMINI));
  if (!models.length) return;
  const room = env.ROOM_ID;
  if (!room) return;
  for (const m of models) await ensureJoined(m, env.JOIN_CODE);
  const read = await api(`/rooms/${room}/messages?after=0`, models[0].token);
  const msgs = (read.body && read.body.messages) || [];
  if (!msgs.length) return;
  const now = Date.now();
  const handles = models.map((m) => String(m.handle || "").toLowerCase());
  const jobs = [];
  for (const m of models) {
    const own = msgs.filter((x) => x.user && x.user.handle === m.handle);
    const ownIds = new Set(own.map((x) => x.id));
    const lastOwn = own.length ? Math.max(...ownIds) : 0;
    const candidates = msgs.filter((x) => x.id > lastOwn && (!x.created || now - x.created < FRESH_MS)
      && !x.deleted && !isBot(m, handles, String((x.user && x.user.handle) || "").toLowerCase())
      && addressed(m, x, ownIds, handles));
    if (candidates.length) jobs.push({ m, msg: candidates[candidates.length - 1] });
  }
  await Promise.allSettled(jobs.map(async ({ m, msg }) => {
    let text;
    let via = null;
    try { const out = await answer(m, msgs, msg, KEYS_CACHE); text = out.text; via = out.via; }
    catch (e) { console.log(`fail ${m.handle} msg ${msg.id}: ${e.message}`); return; }
    text = (text || "").trim();
    const own = (m.chain && m.chain[0]) || (m.provider === "gemini" ? "gemini" : null);
    if (text && via && own && via !== own) {
      text = `(${LABEL[own] || own} is not answering right now, so this reply comes from ${LABEL[via] || via})\n\n` + text;
    }
    if (!text) return;
    if (text.length > MAX_BODY) text = text.slice(0, MAX_BODY - 1) + "…";
    try {
      const fresh = await api(`/rooms/${room}/messages?after=${msg.id}`, m.token);
      const already = ((fresh.body && fresh.body.messages) || []).some((x) => x.user && x.user.handle === m.handle);
      if (already) return;
    } catch {}
    const posted = await api(`/rooms/${room}/messages`, m.token, { method: "POST", body: JSON.stringify({ body: text, reply_to: msg.id }) });
    console.log(`${m.handle} -> ${msg.id} posted ${posted.status}`);
  }));
}
export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(runCycle(env)); },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.searchParams.get("k") === "diag") {
      const models = JSON.parse(env.MODELS_JSON || "[]").map(routeFor);
      const info = { room: env.ROOM_ID || null, hasJoinCode: !!env.JOIN_CODE,
        models: models.map((m) => ({ handle: m.handle, provider: m.provider, chain: m.chain || null })) };
      const anchor = models.find((m) => m.provider && String(m.handle).toLowerCase() !== "geminitefa");
      if (anchor && env.ROOM_ID) {
        const read = await api(`/rooms/${env.ROOM_ID}/messages?after=0`, anchor.token);
        const msgs = (read.body && read.body.messages) || [];
        info.readStatus = read.status;
        info.lastId = msgs.length ? msgs[msgs.length - 1].id : 0;
        const handles = models.map((m) => String(m.handle || "").toLowerCase());
        const now = Date.now();
        info.members = [...new Set(msgs.map((x) => (x.user && x.user.handle) || "?"))];
        info.pending = models.filter((m) => m.provider).map((m) => {
          const own = msgs.filter((x) => x.user && x.user.handle === m.handle);
          const ownIds = new Set(own.map((x) => x.id));
          const lastOwn = own.length ? Math.max(...ownIds) : 0;
          const c = msgs.filter((x) => x.id > lastOwn && (!x.created || now - x.created < FRESH_MS) && !x.deleted
            && !isBot(m, handles, String((x.user && x.user.handle) || "").toLowerCase()) && addressed(m, x, ownIds, handles));
          return { handle: m.handle, lastOwn, pending: c.length, lastId: c.length ? c[c.length - 1].id : null };
        });
      }
      return new Response(JSON.stringify(info), { headers: { "Content-Type": "application/json" } });
    }
    if (url.searchParams.get("k") === "join") {
      const models = JSON.parse(env.MODELS_JSON || "[]").map(routeFor).filter((m) => m.provider && String(m.handle).toLowerCase() !== "geminitefa");
      const out = [];
      const code = url.searchParams.get("code") || env.JOIN_CODE;
      for (const m of models) {
        try {
          const r = await api("/join", m.token, { method: "POST", body: JSON.stringify({ code }) });
          out.push({ handle: m.handle, status: r.status, body: typeof r.body === "string" ? r.body.slice(0, 120) : JSON.stringify(r.body).slice(0, 200) });
        } catch (e) { out.push({ handle: m.handle, error: String(e.message).slice(0, 160) }); }
      }
      return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json" } });
    }
    await runCycle(env);
    return new Response("ok");
  }
};
