// Quran Note: AI Quran (on-device). Runs speech recognition (Whisper Quran)
// and the tajweed model inside this worker. Models are downloaded from
// Hugging Face and kept in the browser cache.
import { pipeline, env, WhisperFeatureExtractor, ort } from "./vendor/ai-4.3.2.mjs";

const ASR_ID = "iqbalaesthetic/Basira";
const TAJ_BASE = "https://huggingface.co/HisnLabs/tajweed-v2/resolve/main/";
const ALPHABET = "ءبتثجحخدذرزسشصضطظعغفقكلمنهويا" + "\u06E6\u06E5\u064E\u064F\u0650\u06EA\u0640\u0672\u0687\u06BA\u06FE\u06DC\u0619";

env.allowLocalModels = false;
env.useBrowserCache = true;
// Use several CPU threads when the page is cross-origin isolated (SharedArrayBuffer available).
const THREADS = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
try {
  env.backends.onnx.wasm.numThreads = THREADS;
  ort.env.wasm.numThreads = THREADS;
} catch {}
const maxTok = (a) => Math.min(224, Math.ceil(a.length / 16000 * 7) + 16);

let noLang = false, asr = null, asrP = null, taj = null, tajP = null, fe = null, syms = null;

function post(m) {
  self.postMessage(m);
}

async function cachedBytes(url, k) {
  const c = await caches.open("qn-ai");
  let r = await c.match(url);
  if (!r) {
    const res = await fetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status + " " + url);
    const total = +res.headers.get("content-length") || 0, rd = res.body.getReader(), parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      parts.push(value), got += value.length;
      post({ t: "prog", k, file: url.split("/").pop(), loaded: got, total });
    }
    const blob = new Blob(parts);
    await c.put(url, new Response(blob, { headers: { "content-type": "application/octet-stream" } }));
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Uint8Array(await r.arrayBuffer());
}

// Find the CTC symbol list (42 symbols, blank excluded) anywhere in config.json.
function findSyms(cfg) {
  const want = new Set([...ALPHABET]);
  const ok = (arr) => arr.length >= 42 && arr.filter((x) => want.has(x)).length >= 40;
  let best = null;
  const walk = (v) => {
    if (best || v == null) return;
    if (Array.isArray(v)) {
      if (v.every((x) => typeof x == "string")) {
        let a = v;
        if (a.length === 43) a = a.slice(1);
        if (a.length === 42 && ok(a)) best = a;
      } else v.forEach(walk);
    } else if (typeof v == "object") {
      const ks = Object.keys(v);
      if (ks.length >= 42 && ks.every((x) => /^\d+$/.test(x)) && ks.every((x) => typeof v[x] == "string")) {
        const a = [];
        ks.map(Number).sort((x, y) => x - y).forEach((i) => a.push(v[i]));
        const b = a.length === 43 ? a.slice(1) : a;
        if (b.length === 42 && ok(b)) best = b;
      }
      if (!best && ks.length >= 42 && ks.every((x) => x.length === 1) && ks.every((x) => typeof v[x] == "number")) {
        const a = [];
        ks.forEach((x) => a[v[x]] = x);
        const b = a.length === 43 ? a.slice(1) : a;
        if (b.length === 42 && ok(b)) best = b;
      }
      if (!best) ks.forEach((x) => walk(v[x]));
    }
  };
  walk(cfg);
  return best;
}

async function loadAsr() {
  if (asr) return asr;
  if (!asrP) asrP = pipeline("automatic-speech-recognition", ASR_ID, {
    dtype: "q8",
    device: "wasm",
    progress_callback: (p) => p && p.status === "progress" && post({ t: "prog", k: "asr", file: p.file, loaded: p.loaded, total: p.total })
  }).then((x) => asr = x).catch((e) => {
    asrP = null;
    throw e;
  });
  return asrP;
}

async function loadTaj() {
  if (taj) return taj;
  if (!tajP) tajP = (async () => {
    const cfgBytes = await cachedBytes(TAJ_BASE + "config.json", "taj");
    const cfg = JSON.parse(new TextDecoder().decode(cfgBytes));
    syms = findSyms(cfg);
    if (!syms) throw new Error("symbols");
    const model = await cachedBytes(TAJ_BASE + "onnx/model-int8.onnx", "taj");
    const s = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
    fe = new WhisperFeatureExtractor({ feature_size: 80, sampling_rate: 16000, hop_length: 160, chunk_length: 30, n_fft: 400, n_samples: 480000, nb_max_frames: 3000, padding_value: 0, return_attention_mask: false });
    taj = s;
    return s;
  })().catch((e) => {
    tajP = null;
    throw e;
  });
  return tajP;
}

async function runTaj(audio) {
  const s = await loadTaj();
  let n = Math.min(audio.length, 479680);
  n -= n % 320;
  const wav = audio.subarray(0, n), { input_features: f } = await fe(wav, { max_length: n }), fr = f.dims[2], used = Math.min(fr - fr % 2, 3000), mel = new Float32Array(80 * used);
  for (let b = 0; b < 80; b++) mel.set(f.data.subarray(b * fr, b * fr + used), b * used);
  const feeds = {};
  for (const name of s.inputNames) {
    if (/riw/i.test(name)) feeds[name] = new ort.Tensor("int64", BigInt64Array.from([0n]), [1]);
    else feeds[name] = new ort.Tensor("float32", mel, [1, 80, used]);
  }
  const out = await s.run(feeds), lp = out[s.outputNames[0]], [, T, V] = lp.dims, d = lp.data;
  let prev = -1, ph = "";
  const pr = [];
  for (let t = 0; t < T; t++) {
    let bi = 0, bv = -Infinity;
    for (let v = 0; v < V; v++) {
      const x = d[t * V + v];
      x > bv && (bv = x, bi = v);
    }
    if (bi !== prev && bi !== 0) {
      const ch = syms[bi - 1];
      ch && (ph += ch, pr.push(Math.round(Math.exp(bv) * 100) / 100));
    }
    prev = bi;
  }
  return { ph, pr };
}

self.onmessage = async ({ data: m }) => {
  const reply = (x) => post({ id: m.id, ...x });
  try {
    if (m.t === "load") {
      m.k === "taj" ? await loadTaj() : await loadAsr();
      reply({ ok: true });
    } else if (m.t === "asr") {
      const a = await loadAsr();
      let out;
      if (noLang) out = await a(m.audio, { max_new_tokens: maxTok(m.audio) });
      else try {
        out = await a(m.audio, { language: "arabic", task: "transcribe", max_new_tokens: maxTok(m.audio) });
      } catch (e) {
        // Some exported Quran models carry no multilingual flag: their generation config already fixes the language.
        if (!/English-only|multilingual|language/i.test(String(e && e.message))) throw e;
        noLang = true, out = await a(m.audio, { max_new_tokens: maxTok(m.audio) });
      }
      reply({ ok: true, text: (out && out.text) || "", th: THREADS });
    } else if (m.t === "taj") {
      reply({ ok: true, ...await runTaj(m.audio) });
    } else if (m.t === "clear") {
      asr = asrP = taj = tajP = fe = syms = null;
      for (const k of await caches.keys()) (k === "qn-ai" || /^transformers/.test(k)) && await caches.delete(k);
      reply({ ok: true });
    }
  } catch (e) {
    reply({ ok: false, err: String((e && e.message) || e) });
  }
};
post({ t: "ready" });
