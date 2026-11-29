"use strict";
const $ = (id) => document.getElementById(id);

// 既定の Worker。index.html の CSP（connect-src）と必ず揃える。
// 独自の Worker を使う場合は、ここと CSP の両方を書き換える。
const DEFAULT_WORKER_URL = "https://minutes-ai-worker.inverted-triangle-leef.workers.dev";
const ALLOWED_WORKER_ORIGINS = [DEFAULT_WORKER_URL];

const LS = {
  url: "minutesai_worker_url",
  openai: "minutesai_openai_key",
  anthropic: "minutesai_anthropic_key",
  lang: "minutesai_language",
  notionEnabled: "minutesai_notion_enabled",
  notionToken: "minutesai_notion_token",
  notionDbId: "minutesai_notion_db_id",
  slackEnabled: "minutesai_slack_enabled",
  slackWebhook: "minutesai_slack_webhook",
};
// 秘密情報の入力欄。保存済みの値は入力欄に書き戻さず、状態表示（末尾4文字）だけを出す。
const SECRET_FIELDS = [
  { input: "openaiKey", key: LS.openai, state: "openaiKeyState" },
  { input: "anthropicKey", key: LS.anthropic, state: "anthropicKeyState" },
  { input: "notionToken", key: LS.notionToken, state: "notionTokenState" },
  { input: "slackWebhook", key: LS.slackWebhook, state: "slackWebhookState" },
];
const NOTION_URL_PREFIX = "https://www.notion.so/";
const ALLOWED_EXT = ["mp3", "mp4", "wav", "m4a"];
const MAX_SIZE = 25 * 1024 * 1024;
// 25MB を超える音声は、ブラウザで 16kHz モノラルに変換し、約10分ごとの WAV に分けて /transcribe に送る。
// 16kHz・16bit・モノラルの WAV は 32KB/秒なので、10分で約 19.2MB（Whisper の 25MB 上限に収まる）。
// 分割前に音声全体をデコードしてメモリに載せるため、元ファイルの上限を設ける。
const MAX_LONG_SIZE = 200 * 1024 * 1024;
const CHUNK_SAMPLE_RATE = 16000;
const CHUNK_SECONDS = 600;
// 区切り位置は目標時刻の手前この秒数の範囲で、最も静かな箇所を選ぶ（単語の途中で切らないため）
const SPLIT_SEARCH_SECONDS = 15;
// Worker のレート制限（429）に当たったときの待ち時間と再試行回数
const RATE_LIMIT_WAIT_MS = 30000;
const RATE_LIMIT_RETRIES = 3;
const WORKER_RATE_LIMIT_MSG = "リクエストが多すぎます";
let selectedFile = null;
// 入力モード: "audio"（音声ファイル → /minutes）/ "text"（文字起こしテキスト → /generate + /extract）
let inputMode = "audio";
// 貼り付けテキストの上限（文字数）。プロンプトと合わせてモデルのコンテキストに収まる範囲に抑える。
const MAX_TRANSCRIPT_CHARS = 100000;
const TEXT_FILE_EXT = ["txt", "vtt", "srt"];
const MAX_TEXT_FILE_SIZE = 2 * 1024 * 1024;
// 直近に生成されたアクションアイテム（/minutes レスポンスから自動セット）
let currentActionItems = [];
let minutesGenerated = false;
const PRIORITY_LABEL = { high: "高", medium: "中", low: "低" };

/* ---- Worker URL の検証 ---- */
// 戻り値: { url } または { error }（エラー文は日本語）
function validateWorkerUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return { url: DEFAULT_WORKER_URL };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { error: "Worker エンドポイント URL の形式が正しくありません。" };
  }
  if (u.protocol !== "https:") {
    return { error: "Worker エンドポイント URL は https:// で始まる URL を入力してください。" };
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== "/")) {
    return { error: "Worker エンドポイント URL にはパス・クエリ・認証情報を含めないでください。" };
  }
  if (!ALLOWED_WORKER_ORIGINS.includes(u.origin)) {
    return { error: `このページから接続できる Worker は既定の ${DEFAULT_WORKER_URL} のみです。` };
  }
  return { url: u.origin };
}

// 実行時に使う Worker URL。入力欄が不正なら null を返してステータスにエラーを出す。
function getWorkerUrl() {
  const r = validateWorkerUrl($("workerUrl").value);
  if (r.error) { setStatus(r.error, "err"); return null; }
  return r.url;
}

/* ---- 秘密情報 ---- */
function secretValue(f) {
  return $(f.input).value.trim() || localStorage.getItem(f.key) || "";
}
function renderSecretState(f) {
  const saved = localStorage.getItem(f.key) || "";
  const el = $(f.state);
  const input = $(f.input);
  if (!input.dataset.placeholder) input.dataset.placeholder = input.placeholder;
  if (saved) {
    el.textContent = saved.length > 8 ? `設定済み（末尾4文字: ${saved.slice(-4)}）` : "設定済み";
    el.classList.add("set");
    input.placeholder = "変更する場合のみ入力";
  } else {
    el.textContent = "未設定";
    el.classList.remove("set");
    input.placeholder = input.dataset.placeholder;
  }
}

/* ---- 設定の読み書き（localStorage） ---- */
function loadSettings() {
  // 保存済み Worker URL を検証し、許可外（旧 ?worker= で保存された値など）は破棄する
  const storedUrl = localStorage.getItem(LS.url) || "";
  let discarded = false;
  if (storedUrl && validateWorkerUrl(storedUrl).error) {
    localStorage.removeItem(LS.url);
    discarded = true;
  }
  $("workerUrl").value = discarded ? "" : storedUrl;
  $("workerUrl").placeholder = DEFAULT_WORKER_URL;
  SECRET_FIELDS.forEach(renderSecretState);
  $("language").value = localStorage.getItem(LS.lang) || "";
  // 連携設定
  $("notionEnabled").checked = localStorage.getItem(LS.notionEnabled) === "1";
  $("notionDbId").value = localStorage.getItem(LS.notionDbId) || "";
  $("slackEnabled").checked = localStorage.getItem(LS.slackEnabled) === "1";
  syncIntegrationFields();
  updateSendButton();
  if (discarded) {
    setStatus("保存されていた Worker URL は許可されていないため破棄し、既定の Worker に戻しました。", "err");
  }
}
function saveSettings() {
  const raw = $("workerUrl").value.trim();
  const r = validateWorkerUrl(raw);
  if (r.error) { setStatus(r.error, "err"); return; }
  if (raw) localStorage.setItem(LS.url, r.url);
  else localStorage.removeItem(LS.url);
  $("workerUrl").value = raw ? r.url : "";

  // 秘密情報は入力があったときだけ上書きし、保存後は入力欄を空に戻す
  SECRET_FIELDS.forEach((f) => {
    const v = $(f.input).value.trim();
    if (v) localStorage.setItem(f.key, v);
    $(f.input).value = "";
    renderSecretState(f);
  });
  localStorage.setItem(LS.lang, $("language").value);
  localStorage.setItem(LS.notionEnabled, $("notionEnabled").checked ? "1" : "0");
  localStorage.setItem(LS.notionDbId, $("notionDbId").value.trim());
  localStorage.setItem(LS.slackEnabled, $("slackEnabled").checked ? "1" : "0");
  updateSendButton();
  setStatus("設定を保存しました。", "ok");
}
function clearSettings() {
  Object.values(LS).forEach((k) => localStorage.removeItem(k));
  SECRET_FIELDS.forEach((f) => { $(f.input).value = ""; });
  loadSettings();
  setStatus("保存した設定を消去しました。", "ok");
}

/* ---- 連携設定のフィールド表示切り替え ---- */
function syncIntegrationFields() {
  $("notionFields").style.display = $("notionEnabled").checked ? "block" : "none";
  $("slackFields").style.display = $("slackEnabled").checked ? "block" : "none";
}

/* ---- ステータス表示（innerHTML を使わない） ---- */
function setStatus(msg, kind, busy) {
  const el = $("status");
  el.className = kind || "";
  el.replaceChildren();
  if (busy) {
    const sp = document.createElement("span");
    sp.className = "spinner";
    el.appendChild(sp);
  }
  if (msg) el.appendChild(document.createTextNode(msg));
  if (busy && busySince !== null) {
    const t = document.createElement("span");
    t.className = "elapsed";
    t.textContent = formatElapsed();
    el.appendChild(t);
  }
}

/* ---- 経過時間（処理中のステータスの末尾に「経過 1:23」を出す） ---- */
let busySince = null;
let elapsedTimer = null;
function formatElapsed() {
  const sec = Math.floor((Date.now() - busySince) / 1000);
  return `経過 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}
function startElapsed() {
  busySince = Date.now();
  elapsedTimer = setInterval(() => {
    const t = document.querySelector("#status .elapsed");
    if (t) t.textContent = formatElapsed();
  }, 1000);
}
function stopElapsed() {
  clearInterval(elapsedTimer);
  elapsedTimer = null;
  busySince = null;
}

/* ---- ファイル選択 ---- */
function pickFile(file) {
  if (!file) return;
  const ext = file.name.includes(".") ? file.name.split(".").pop().toLowerCase() : "";
  if (!ALLOWED_EXT.includes(ext)) {
    setStatus("非対応のファイル形式です。対応形式: mp3 / mp4 / wav / m4a", "err");
    selectedFile = null; $("runBtn").disabled = true; $("filename").textContent = "";
    return;
  }
  if (file.size > MAX_LONG_SIZE) {
    setStatus("ファイルサイズが上限（200MB）を超えています。音声を短く分けるか、圧縮してください。", "err");
    selectedFile = null; $("runBtn").disabled = true; $("filename").textContent = "";
    return;
  }
  const isLong = file.size > MAX_SIZE;
  if (isLong && !getOfflineAudioContext()) {
    setStatus("このブラウザは 25MB を超える音声の分割に対応していません。最新の Chrome・Edge・Safari・Firefox をお使いください。", "err");
    selectedFile = null; $("runBtn").disabled = true; $("filename").textContent = "";
    return;
  }
  selectedFile = file;
  const mb = (file.size / 1024 / 1024).toFixed(1);
  $("filename").textContent = isLong
    ? `選択中: ${file.name}（${mb}MB）— 25MB を超えるため、約10分ごとに分けて文字起こしします`
    : `選択中: ${file.name}（${mb}MB）`;
  $("runBtn").disabled = false;
  setStatus("");
}

/* ---- 入力モードの切り替え ---- */
function setInputMode(mode) {
  inputMode = mode === "text" ? "text" : "audio";
  const isText = inputMode === "text";
  $("modeAudio").classList.toggle("active", !isText);
  $("modeText").classList.toggle("active", isText);
  $("modeAudio").setAttribute("aria-selected", String(!isText));
  $("modeText").setAttribute("aria-selected", String(isText));
  $("audioPane").style.display = isText ? "none" : "block";
  $("textPane").style.display = isText ? "block" : "none";
  setStatus("");
  updateRunButton();
}

function updateRunButton() {
  if (inputMode === "text") {
    const len = $("transcriptInput").value.trim().length;
    $("runBtn").disabled = len === 0 || len > MAX_TRANSCRIPT_CHARS;
  } else {
    $("runBtn").disabled = !selectedFile;
  }
}

function updateCharCount() {
  const len = $("transcriptInput").value.trim().length;
  const el = $("charCount");
  el.textContent = `${len.toLocaleString()} / ${MAX_TRANSCRIPT_CHARS.toLocaleString()} 文字`;
  el.classList.toggle("over", len > MAX_TRANSCRIPT_CHARS);
  updateRunButton();
}

/* ---- 字幕ファイル（.vtt / .srt）からテキストだけを取り出す ---- */
// タイムスタンプ行（-->）のあるブロックだけを本文として扱い、ヘッダー・NOTE・STYLE・キュー番号は落とす。
// Teams の <v 話者名>…</v> は「話者名: …」にし、同じ話者が続く行は1行にまとめる。
function subtitleToText(raw) {
  const blocks = String(raw).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n\s*\n/);
  const out = [];
  let lastSpeaker = null;
  for (const block of blocks) {
    const lines = block.split("\n");
    const ts = lines.findIndex((l) => l.includes("-->"));
    if (ts < 0) continue;
    for (const line of lines.slice(ts + 1)) {
      let speaker = null;
      let text = line.replace(/<v(?:\.[^\s>]*)?\s+([^>]+)>/g, (_, name) => {
        speaker = name.trim();
        return "";
      });
      text = text.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
      if (!text) continue;
      if (speaker && speaker === lastSpeaker && out.length) {
        out[out.length - 1] += " " + text;
      } else {
        out.push(speaker ? `${speaker}: ${text}` : text);
        lastSpeaker = speaker;
      }
    }
  }
  return out.join("\n");
}

function loadTextFile(file) {
  if (!file) return;
  const ext = file.name.includes(".") ? file.name.split(".").pop().toLowerCase() : "";
  if (!TEXT_FILE_EXT.includes(ext)) {
    setStatus("非対応のファイル形式です。対応形式: .txt / .vtt / .srt", "err");
    return;
  }
  if (file.size > MAX_TEXT_FILE_SIZE) {
    setStatus("テキストファイルが大きすぎます（上限 2MB）。", "err");
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const raw = String(reader.result || "");
    const text = ext === "txt" ? raw.replace(/^\uFEFF/, "") : subtitleToText(raw);
    if (!text.trim()) {
      setStatus("ファイルから文字起こしテキストを読み取れませんでした。", "err");
      return;
    }
    $("transcriptInput").value = text;
    updateCharCount();
    setStatus(`${file.name} を読み込みました。`, "ok");
  };
  reader.onerror = () => setStatus("ファイルの読み込みに失敗しました。", "err");
  reader.readAsText(file, "utf-8");
}

/* ---- 生成結果の表示（音声・テキスト共通） ---- */
function showResult(minutes, transcript, actionItems) {
  $("output").value = minutes || "";
  $("output").readOnly = false;
  $("transcript").textContent = transcript || "";
  $("outputWrap").style.display = "block";
  currentActionItems = Array.isArray(actionItems) ? actionItems : [];
  renderActionItems(currentActionItems);
  minutesGenerated = true;
  updateSendButton();
  setStatus("議事録を生成しました。", "ok");
  $("outputWrap").scrollIntoView({ behavior: "smooth" });
}

async function run() {
  startElapsed();
  try {
    await (inputMode === "text" ? runFromText() : runFromAudio());
  } finally {
    stopElapsed();
  }
}

/* ---- 議事録生成（文字起こしテキスト → /generate と /extract を並列に呼ぶ） ---- */
async function runFromText() {
  const url = getWorkerUrl();
  if (!url) return;
  const anthropicKey = secretValue(SECRET_FIELDS[1]);
  const transcript = $("transcriptInput").value.trim();

  if (!anthropicKey) { setStatus("Anthropic APIキーを入力してください。", "err"); return; }
  if (!transcript) { setStatus("文字起こしテキストを入力してください。", "err"); return; }
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    setStatus(`文字起こしテキストが上限（${MAX_TRANSCRIPT_CHARS.toLocaleString()}文字）を超えています。`, "err");
    return;
  }

  $("runBtn").disabled = true;
  try {
    await generateFromTranscript(url, anthropicKey, transcript);
  } catch (e) {
    setStatus("通信に失敗しました。Worker の URL と CORS 設定をご確認ください。", "err");
  } finally {
    updateRunButton();
  }
}

// 文字起こし済みテキストから /generate（ストリーミング）と /extract を並列に呼び、結果を表示する。
// /minutes と同じ扱い：議事録生成の失敗を優先して表示し、抽出の失敗は空配列にする。
// Worker が SSE を返さない（ストリーミング非対応の旧版）ときは JSON として読む。
// 通信失敗は例外として呼び出し元に返す。
async function generateFromTranscript(url, anthropicKey, transcript) {
  const headers = { "content-type": "application/json", "x-anthropic-key": anthropicKey };
  const extractP = fetch(url + "/extract", { method: "POST", headers, body: JSON.stringify({ transcript }) })
    .then(async (resp) => ({ resp, data: await resp.json().catch(() => ({})) }))
    .catch(() => null);

  // 生成中の議事録をそのまま出力欄に流し込む（完了までは編集不可）
  const out = $("output");
  minutesGenerated = false;
  updateSendButton();
  out.value = "";
  out.readOnly = true;
  $("transcript").textContent = transcript;
  $("outputWrap").style.display = "block";
  $("actionItemsWrap").style.display = "none";
  const fail = (msg) => {
    $("outputWrap").style.display = "none";
    setStatus(msg, "err");
  };
  setStatus("議事録を生成しています…", "work", true);

  let minutes;
  try {
    const resp = await fetch(url + "/generate", {
      method: "POST",
      headers,
      body: JSON.stringify({ transcript, stream: true }),
    });
    const ctype = resp.headers.get("content-type") || "";
    if (resp.ok && ctype.includes("text/event-stream") && resp.body) {
      const r = await readMinutesStream(resp.body, (text) => {
        out.value = text;
        out.scrollTop = out.scrollHeight;
        setStatus(`議事録を生成しています…（${text.length.toLocaleString()} 文字）`, "work", true);
      });
      if (r.error) { fail(r.error); return; }
      minutes = r.minutes;
    } else {
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) { fail(data.error || `エラーが発生しました（${resp.status}）。`); return; }
      minutes = data.minutes;
    }
  } catch (e) {
    $("outputWrap").style.display = "none";
    throw e;
  } finally {
    out.readOnly = false;
  }

  setStatus("アクションアイテムを抽出しています…", "work", true);
  const ext = await extractP;
  const items = ext && ext.resp.ok ? ext.data.action_items : [];
  showResult(minutes, transcript, items);
}

// Worker の SSE（delta / done / error）を読む。onText には途中までの全文を渡す。
// 戻り値: { minutes } または { error }
async function readMinutesStream(body, onText) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += value;
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = "message";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).replace(/^ /, "");
      }
      let payload;
      try { payload = JSON.parse(data); } catch { continue; }
      if (event === "delta" && typeof payload.text === "string") {
        text += payload.text;
        onText(text);
      } else if (event === "done") {
        return { minutes: String(payload.minutes || text) };
      } else if (event === "error") {
        return { error: String(payload.error || "議事録の生成中にエラーが発生しました。") };
      }
    }
    if (done) return { error: "議事録の生成が途中で終了しました。もう一度お試しください。" };
  }
}

/* ---- 議事録生成（音声ファイル → /transcribe で文字起こし → generateFromTranscript） ---- */
// 文字起こしと議事録生成を分けて呼ぶことで、いまどの段階か・生成中の議事録を画面に出せる。
async function runFromAudio() {
  const url = getWorkerUrl();
  if (!url) return;
  const openaiKey = secretValue(SECRET_FIELDS[0]);
  const anthropicKey = secretValue(SECRET_FIELDS[1]);

  if (!openaiKey) { setStatus("OpenAI APIキーを入力してください。", "err"); return; }
  if (!anthropicKey) { setStatus("Anthropic APIキーを入力してください。", "err"); return; }
  if (!selectedFile) { setStatus("音声ファイルを選択してください。", "err"); return; }

  $("runBtn").disabled = true;
  try {
    const transcript = selectedFile.size > MAX_SIZE
      ? await transcribeLongAudio(url, openaiKey, selectedFile)
      : await transcribeAudio(url, openaiKey, selectedFile);
    if (transcript === null) return;
    if (!transcript) {
      setStatus("音声から文字を認識できませんでした。", "err");
      return;
    }
    if (transcript.length > MAX_TRANSCRIPT_CHARS) {
      setStatus(`文字起こし結果が上限（${MAX_TRANSCRIPT_CHARS.toLocaleString()}文字）を超えたため、議事録を生成できません。音声を分けてお試しください。`, "err");
      return;
    }
    await generateFromTranscript(url, anthropicKey, transcript);
  } catch (e) {
    $("output").readOnly = false;
    setStatus("通信に失敗しました。Worker の URL と CORS 設定をご確認ください。", "err");
  } finally {
    updateRunButton();
  }
}

/* ---- 25MB を超える音声：分割して文字起こし ---- */
function getOfflineAudioContext() {
  return window.OfflineAudioContext || window.webkitOfflineAudioContext || null;
}

// 音声ファイルをデコードし、CHUNK_SAMPLE_RATE のモノラル波形（Float32Array）にする。
// decodeAudioData は結果をコンテキストのサンプルレートにリサンプリングする。
// ステレオはチャンネル0のバッファにその場で平均を書き込み、追加のメモリを確保しない。
async function decodeToMono(file) {
  const Ctx = getOfflineAudioContext();
  const ctx = new Ctx(1, 1, CHUNK_SAMPLE_RATE);
  const audio = await ctx.decodeAudioData(await file.arrayBuffer());
  const mono = audio.getChannelData(0);
  const n = audio.numberOfChannels;
  if (n > 1) {
    const others = [];
    for (let c = 1; c < n; c++) others.push(audio.getChannelData(c));
    for (let i = 0; i < mono.length; i++) {
      let s = mono[i];
      for (const ch of others) s += ch[i];
      mono[i] = s / n;
    }
  }
  return mono;
}

// 区切り位置（サンプル番号）の配列を返す。先頭は 0、末尾は length。
// 各区間は CHUNK_SECONDS 以下で、区切りは目標時刻の手前 SPLIT_SEARCH_SECONDS の範囲で
// 50ms 単位のエネルギーが最小の箇所にする。
function findSplitPoints(samples, sampleRate) {
  const length = samples.length;
  const chunk = CHUNK_SECONDS * sampleRate;
  const search = SPLIT_SEARCH_SECONDS * sampleRate;
  const frame = Math.max(1, Math.round(sampleRate * 0.05));
  const points = [0];
  let start = 0;
  while (length - start > chunk) {
    const target = start + chunk;
    let best = target;
    let bestEnergy = Infinity;
    for (let f = Math.max(start + 1, target - search); f + frame <= target; f += frame) {
      let e = 0;
      for (let i = f; i < f + frame; i++) e += samples[i] * samples[i];
      if (e < bestEnergy) { bestEnergy = e; best = f + (frame >> 1); }
    }
    points.push(best);
    start = best;
  }
  points.push(length);
  return points;
}

// 区間がほぼ無音か（Whisper は無音に対して存在しない文を返すことがあるので送らない）
function isSilent(samples, start, end) {
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i] * samples[i];
  return end <= start || Math.sqrt(sum / (end - start)) < 1e-4;
}

// 16bit PCM・モノラルの WAV を作る
function encodeWav(samples, start, end, sampleRate) {
  const n = end - start;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[start + i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1区間を /transcribe に送る。Worker のレート制限（429）だけは待って再試行する。
// OpenAI 側の 429（レート制限・残高不足）は再試行しない。
// 戻り値: { text } または { error }。通信失敗は例外。
async function transcribeChunk(url, openaiKey, blob, name, lang, onWait) {
  for (let attempt = 0; ; attempt++) {
    const fd = new FormData();
    fd.append("file", blob, name);
    if (lang) fd.append("language", lang);
    const resp = await fetch(url + "/transcribe", {
      method: "POST",
      headers: { "x-openai-key": openaiKey },
      body: fd,
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok) return { text: String(data.transcript || "") };
    const isWorkerRateLimit = resp.status === 429 && String(data.error || "").startsWith(WORKER_RATE_LIMIT_MSG);
    if (isWorkerRateLimit && attempt < RATE_LIMIT_RETRIES) {
      onWait(RATE_LIMIT_WAIT_MS);
      await sleep(RATE_LIMIT_WAIT_MS);
      continue;
    }
    return { error: data.error || `エラーが発生しました（${resp.status}）。` };
  }
}

const rateLimitWaitStatus = (progress) => (ms) =>
  setStatus(`${progress} — リクエストが多いため ${ms / 1000} 秒待って再試行します`, "work", true);

// 25MB 以下：ファイルをそのまま /transcribe に送る。
// 戻り値: 文字起こし（trim 済み）。失敗時はステータスにエラーを出して null。
async function transcribeAudio(url, openaiKey, file) {
  const progress = "文字起こし中…（音声の長さによっては数分かかります）";
  setStatus(progress, "work", true);
  const r = await transcribeChunk(url, openaiKey, file, file.name, $("language").value, rateLimitWaitStatus(progress));
  if (r.error) {
    setStatus(r.error, "err");
    return null;
  }
  return r.text.trim();
}

// 25MB 超：分割して順に /transcribe に送り、結合する。戻り値は transcribeAudio と同じ。
async function transcribeLongAudio(url, openaiKey, file) {
  setStatus("音声を読み込んで分割しています…（長い音声は数十秒かかります）", "work", true);
  let samples;
  try {
    samples = await decodeToMono(file);
  } catch (e) {
    setStatus("音声を読み込めませんでした。ファイルが壊れているか、このブラウザが対応していない形式・コーデックです。音声が長すぎてメモリが足りない場合もあります。", "err");
    return null;
  }
  const points = findSplitPoints(samples, CHUNK_SAMPLE_RATE);
  const total = points.length - 1;
  const lang = $("language").value;
  const texts = [];
  for (let i = 0; i < total; i++) {
    const progress = `文字起こし中… ${i + 1} / ${total}（約10分ごとに分割）`;
    setStatus(progress, "work", true);
    if (isSilent(samples, points[i], points[i + 1])) continue;
    const blob = encodeWav(samples, points[i], points[i + 1], CHUNK_SAMPLE_RATE);
    const name = `part-${String(i + 1).padStart(2, "0")}.wav`;
    const r = await transcribeChunk(url, openaiKey, blob, name, lang, rateLimitWaitStatus(progress));
    if (r.error) {
      setStatus(`${i + 1} / ${total} 番目の区間の文字起こしに失敗しました: ${r.error}`, "err");
      return null;
    }
    if (r.text.trim()) texts.push(r.text.trim());
  }
  return texts.join("\n");
}

/* ---- アクションアイテム表示 ---- */
function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
function renderActionItems(items) {
  $("actionItemsWrap").style.display = "block";
  const body = $("actionItemsBody");
  if (!Array.isArray(items) || items.length === 0) {
    body.innerHTML = '<p class="empty-note">アクションアイテムはありませんでした。</p>';
    return;
  }
  const rows = items.map((it) => {
    const prio = ["high", "medium", "low"].includes(it.priority) ? it.priority : "medium";
    const prioLabel = PRIORITY_LABEL[prio] || "中";
    const isUnset = !it.assignee || it.assignee === "未定";
    const assigneeCell = isUnset
      ? '<span class="assignee-unset">未定</span>'
      : escapeHtml(it.assignee);
    const due = it.due_label || it.due || "期限未定";
    return `<tr>
      <td><span class="badge ${prio}">${prioLabel}</span></td>
      <td>${assigneeCell}</td>
      <td class="task">${escapeHtml(it.task)}</td>
      <td>${escapeHtml(due)}</td>
    </tr>`;
  }).join("");
  body.innerHTML = `<div class="table-wrap">
    <table class="action-items">
      <thead>
        <tr><th>優先度</th><th>担当者</th><th>タスク</th><th>期限</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

/* ---- CSV ダウンロード（BOM付き UTF-8・Excel 日本語対応） ---- */
function csvEscape(value) {
  const s = String(value == null ? "" : value);
  // ダブルクォート・カンマ・改行を含む場合はクォートで囲む
  if (/[",\r\n]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}
function downloadBlob(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}
function downloadCsv() {
  if (!currentActionItems.length) {
    setStatus("ダウンロードできるアクションアイテムがありません。", "err");
    return;
  }
  const header = ["No", "担当者", "タスク", "期限", "優先度"];
  const lines = [header.map(csvEscape).join(",")];
  currentActionItems.forEach((it, i) => {
    const due = it.due_label || it.due || "期限未定";
    const prioLabel = PRIORITY_LABEL[it.priority] || it.priority || "中";
    lines.push([
      csvEscape(it.id != null ? it.id : i + 1),
      csvEscape(it.assignee || "未定"),
      csvEscape(it.task || ""),
      csvEscape(due),
      csvEscape(prioLabel),
    ].join(","));
  });
  // CRLF 改行 + 先頭 BOM で Excel との互換性を高める
  const csv = "﻿" + lines.join("\r\n");
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  downloadBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), `action-items-${stamp}.csv`);
}

/* ---- Notion / Slack 連携 ---- */
// 送信ボタンの表示/有効状態を更新する。
// 両方OFF → 非表示。少なくとも一方ON かつ議事録生成済み → 有効。
function updateSendButton() {
  const notionOn = $("notionEnabled").checked;
  const slackOn = $("slackEnabled").checked;
  const btn = $("sendBtn");
  if (!notionOn && !slackOn) {
    btn.style.display = "none";
    return;
  }
  btn.style.display = "";
  btn.disabled = !minutesGenerated;
}

// 議事録の先頭の見出し行（# ...）からタイトルを抽出。無ければ日付ベースで生成。
function deriveTitle() {
  const md = $("output").value || "";
  const m = md.match(/^#\s+(.+)$/m);
  if (m && m[1].trim()) return m[1].trim();
  const d = new Date();
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `議事録_${stamp}`;
}

// Notion のページ URL は https://www.notion.so/ で始まる場合のみリンクにする
function isNotionPageUrl(u) {
  return typeof u === "string" && u.startsWith(NOTION_URL_PREFIX);
}

async function sendToIntegrations() {
  const url = getWorkerUrl();
  if (!url) return;

  const notionEnabled = $("notionEnabled").checked;
  const slackEnabled = $("slackEnabled").checked;
  if (!notionEnabled && !slackEnabled) {
    setStatus("Notion・Slack のいずれかを有効にしてください。", "err");
    return;
  }

  const payload = {
    minutes: $("output").value || "",
    action_items: currentActionItems,
    title: deriveTitle(),
    notion: {
      enabled: notionEnabled,
      token: secretValue(SECRET_FIELDS[2]),
      database_id: $("notionDbId").value.trim(),
    },
    slack: {
      enabled: slackEnabled,
      webhook_url: secretValue(SECRET_FIELDS[3]),
    },
  };

  $("sendBtn").disabled = true;
  setStatus("Notion / Slack に送信しています…", "work", true);

  try {
    const resp = await fetch(url + "/notify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      setStatus(data.error || `エラーが発生しました（${resp.status}）。`, "err");
      return;
    }

    // 結果メッセージを DOM で組み立てる（サーバー由来の文字列は textContent で挿入）
    const parts = [];
    let anyFail = false;
    if (notionEnabled) {
      if (data.notion_ok) {
        if (isNotionPageUrl(data.notion_page_url)) {
          const span = document.createElement("span");
          span.append("✅ ");
          const a = document.createElement("a");
          a.href = data.notion_page_url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.textContent = "Notionページを開く";
          span.appendChild(a);
          parts.push(span);
        } else {
          parts.push("✅ Notionに保存しました");
        }
      } else {
        anyFail = true;
        parts.push(`⚠️ Notion保存失敗: ${data.notion_error || "不明なエラー"}`);
      }
    }
    if (slackEnabled) {
      if (data.slack_ok) {
        parts.push("Slackに通知しました");
      } else {
        anyFail = true;
        parts.push(`⚠️ Slack通知失敗: ${data.slack_error || "不明なエラー"}`);
      }
    }

    const el = $("status");
    el.className = anyFail ? "err" : "ok";
    el.replaceChildren();
    parts.forEach((p, i) => {
      if (i > 0) el.append(" / ");
      el.append(p);
    });
  } catch (e) {
    setStatus("通信に失敗しました。Worker の URL と CORS 設定をご確認ください。", "err");
  } finally {
    updateSendButton();
  }
}

/* ---- コピー / ダウンロード ---- */
async function copyOutput() {
  const text = $("output").value;
  try {
    await navigator.clipboard.writeText(text);
    setStatus("議事録をコピーしました。", "ok");
  } catch {
    setStatus("コピーに失敗しました。手動で選択してコピーしてください。", "err");
  }
}
function downloadOutput() {
  const text = $("output").value;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  downloadBlob(new Blob([text], { type: "text/markdown;charset=utf-8" }), `議事録_${stamp}.md`);
}

/* ---- イベント登録 ---- */
function init() {
  // ?worker= による Worker URL の取り込みは廃止（第三者が細工したリンクで
  // 送信先を差し替えられ、APIキーが漏れるのを防ぐ）。クエリは無視する。
  loadSettings();
  $("saveSettings").addEventListener("click", saveSettings);
  $("clearSettings").addEventListener("click", clearSettings);
  $("runBtn").addEventListener("click", run);
  $("copyBtn").addEventListener("click", copyOutput);
  $("downloadBtn").addEventListener("click", downloadOutput);
  $("csvBtn").addEventListener("click", downloadCsv);
  $("sendBtn").addEventListener("click", sendToIntegrations);
  // 連携チェックボックス：フィールド表示と送信ボタン状態を更新
  $("notionEnabled").addEventListener("change", () => { syncIntegrationFields(); updateSendButton(); });
  $("slackEnabled").addEventListener("change", () => { syncIntegrationFields(); updateSendButton(); });

  const dz = $("dropzone");
  dz.addEventListener("click", () => $("fileInput").click());
  $("fileInput").addEventListener("change", (e) => pickFile(e.target.files[0]));
  ["dragenter", "dragover"].forEach((ev) =>
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("drag"); })
  );
  ["dragleave", "drop"].forEach((ev) =>
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("drag"); })
  );
  dz.addEventListener("drop", (e) => pickFile(e.dataTransfer.files[0]));

  // 文字起こしテキスト入力
  $("modeAudio").addEventListener("click", () => setInputMode("audio"));
  $("modeText").addEventListener("click", () => setInputMode("text"));
  $("transcriptInput").addEventListener("input", updateCharCount);
  $("loadTextBtn").addEventListener("click", () => $("textFileInput").click());
  $("textFileInput").addEventListener("change", (e) => {
    loadTextFile(e.target.files[0]);
    e.target.value = "";
  });
  updateCharCount();
  setInputMode("audio");
}
init();
