/**
 * minutes-ai-worker
 *
 * BYOK（Bring Your Own Key）モデルの議事録生成ツール用 Cloudflare Worker。
 *
 * 役割:
 *   - OpenAI Whisper API へのプロキシ（ブラウザからの直接アクセスは CORS で
 *     ブロックされるため、Worker 経由で中継する）
 *   - Anthropic Claude API を使った議事録生成
 *
 * 重要:
 *   - API キーはリクエストヘッダーで受け取り、その場で外部 API 呼び出しに使うだけ。
 *     Worker / サーバー側には一切保存しない。
 *   - エラーメッセージはすべて日本語で返す。
 *   - 議事録は Worker 側に保存しない。残したい場合は /notify（Notion・Slack 連携）を使う。
 *
 * エンドポイント:
 *   POST /transcribe  音声ファイル(multipart/form-data) → 文字起こしテキスト
 *   POST /generate    文字起こしテキスト(JSON) → Markdown 議事録（"stream": true で SSE）
 *   POST /minutes     /transcribe + /generate を一括実行（action_items 付き）
 *   POST /extract     文字起こし/議事録(JSON) → アクションアイテム JSON 配列
 *   POST /notify      議事録＋アクションアイテムを Notion 保存／Slack 通知
 *   POST /save        常に 410（議事録の保存機能は提供しない。/notify の Notion 連携を案内）
 *   GET  /minutes/:id 常に 410（同上）
 *   GET  /health      ヘルスチェック
 */

import { safeFetch, SsrfError } from "./lib/url-guard.js";
import { enforceRateLimit, RateLimiter } from "./lib/ratelimit.js";
import { parseActionItems } from "./lib/action-items.js";
import { formatJstDisplay } from "./lib/datetime.js";

// Durable Object をバインドした場合に備えてクラスを再エクスポートする（未バインドでも動作）。
export { RateLimiter };

const MAX_FILE_SIZE = 25 * 1024 * 1024; // Whisper API の上限に合わせて 25MB
const ALLOWED_EXTENSIONS = ["mp3", "mp4", "wav", "m4a"];
const WHISPER_MODEL = "whisper-1";
// ユーザーの Anthropic キーで広く利用可能なモデルを既定値とする。
// フロントエンドから model を渡せば上書き可能。
const CLAUDE_MODEL = "claude-sonnet-4-6";
const ANTHROPIC_VERSION = "2023-06-01";

export default {
  async fetch(request, env) {
    const origin = resolveAllowedOrigin(request, env);

    // CORS プリフライト
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      // レート制限（コスト影響の大きいエンドポイントを優先）。
      // テナント（APIキーのハッシュ）単位・IP単位で個別に評価する。
      const rlCfg = rateLimitConfig(request.method, path);
      if (rlCfg) {
        const { ip, tenant } = await rateLimitKeyParts(request);
        const buckets = [];
        if (tenant !== "anon") {
          buckets.push({ key: `rl:${rlCfg.name}:t:${tenant}`, limit: rlCfg.limit, windowMs: rlCfg.windowMs });
        }
        buckets.push({ key: `rl:${rlCfg.name}:ip:${ip}`, limit: rlCfg.ipLimit, windowMs: rlCfg.windowMs });
        const rl = await enforceRateLimit(env, buckets);
        if (!rl.allowed) {
          return json(
            { error: "リクエストが多すぎます。しばらく時間をおいて再度お試しください。" },
            429,
            origin,
            { "Retry-After": String(rl.retryAfter || 60) }
          );
        }
      }

      if (request.method === "GET" && path === "/health") {
        return json({ ok: true, service: "minutes-ai-worker" }, 200, origin);
      }

      if (request.method === "POST" && path === "/transcribe") {
        return await handleTranscribe(request, origin);
      }

      if (request.method === "POST" && path === "/generate") {
        return await handleGenerate(request, origin);
      }

      if (request.method === "POST" && path === "/minutes") {
        return await handleMinutes(request, origin);
      }

      if (request.method === "POST" && path === "/extract") {
        return await handleExtract(request, origin);
      }

      if (request.method === "POST" && path === "/notify") {
        return await handleNotify(request, origin);
      }

      if (request.method === "POST" && path === "/save") {
        return storageNotProvided(origin);
      }

      if (request.method === "GET" && /^\/minutes\/[A-Za-z0-9_-]+$/.test(path)) {
        return storageNotProvided(origin);
      }

      return json({ error: "エンドポイントが見つかりません。" }, 404, origin);
    } catch (err) {
      // 想定外の例外は 500 で日本語化して返す。内部情報（err.message 等）は応答に含めず、
      // API キーを伏せたうえでログにのみ残す。
      console.error(`[minutes-ai] unhandled error on ${request.method} ${path}: ${describeError(err, request)}`);
      return json({ error: "サーバー内部でエラーが発生しました。" }, 500, origin);
    }
  },
};

/* ----------------------------- ハンドラー ----------------------------- */

async function handleTranscribe(request, origin) {
  const openaiKey = getHeaderKey(request, "x-openai-key");
  if (!openaiKey) {
    return json({ error: "OpenAI APIキーが指定されていません。設定画面でキーを入力してください。" }, 401, origin);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: "音声ファイルの読み取りに失敗しました。multipart/form-data 形式で送信してください。" }, 400, origin);
  }

  const file = form.get("file");
  if (!file || typeof file === "string") {
    return json({ error: "音声ファイルが添付されていません。" }, 400, origin);
  }

  const validation = validateFile(file);
  if (validation) return json({ error: validation }, 400, origin);

  const transcript = await callWhisper(file, openaiKey, form.get("language"));
  if (transcript.error) return json({ error: transcript.error }, transcript.status, origin);

  return json({ transcript: transcript.text }, 200, origin);
}

async function handleGenerate(request, origin) {
  const anthropicKey = getHeaderKey(request, "x-anthropic-key");
  if (!anthropicKey) {
    return json({ error: "Anthropic APIキーが指定されていません。設定画面でキーを入力してください。" }, 401, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "リクエスト形式が不正です。JSON で送信してください。" }, 400, origin);
  }

  const transcript = (body.transcript || "").trim();
  if (!transcript) {
    return json({ error: "文字起こしテキストが空です。" }, 400, origin);
  }

  if (body.stream === true) {
    return streamMinutes(transcript, anthropicKey, body.model, origin);
  }

  const result = await callClaude(transcript, anthropicKey, body.model);
  if (result.error) return json({ error: result.error }, result.status, origin);

  return json({ minutes: result.markdown }, 200, origin);
}

const MINUTES_LABELS = {
  connect: "議事録生成APIへの接続に失敗しました。時間をおいて再度お試しください。",
  failure: "議事録の生成に失敗しました",
};
const STREAM_FAILED_MSG = "議事録の生成中にエラーが発生しました。もう一度お試しください。";
const EMPTY_MINUTES_MSG = "議事録の生成結果が空でした。もう一度お試しください。";

// /generate の "stream": true。Anthropic のストリーミング応答を受け、簡略化した SSE で返す。
//   event: delta  data: {"text": "..."}     生成されたテキストの断片
//   event: done   data: {"minutes": "..."}  完了（全文。非ストリーミング時の minutes と同じ）
//   event: error  data: {"error": "..."}    途中で失敗（日本語）
// ストリーム開始前の失敗（キー不正・レート制限など）は、非ストリーミング時と同じ JSON エラーで返す。
async function streamMinutes(transcript, anthropicKey, model, origin) {
  let resp;
  try {
    resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: anthropicHeaders(anthropicKey),
      body: JSON.stringify({ ...anthropicBody(buildMinutesPrompt(transcript), model), stream: true }),
    });
  } catch (e) {
    return json({ error: MINUTES_LABELS.connect }, 502, origin);
  }
  if (!resp.ok || !resp.body) {
    const r = await anthropicErrorResult(resp, MINUTES_LABELS);
    return json({ error: r.error }, r.status, origin);
  }

  const { readable, writable } = new TransformStream();
  pumpMinutesStream(resp.body, writable.getWriter());
  return new Response(readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      ...corsHeaders(origin),
    },
  });
}

async function pumpMinutesStream(body, writer) {
  const encoder = new TextEncoder();
  const send = (event, data) => writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  let full = "";
  let finished = false;
  try {
    for await (const ev of parseSseEvents(body)) {
      if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta" && ev.delta.text) {
        full += ev.delta.text;
        await send("delta", { text: ev.delta.text });
      } else if (ev.type === "error") {
        console.error(`[minutes-ai] anthropic stream error: ${(ev.error && ev.error.type) || "unknown"}`);
        await send("error", { error: STREAM_FAILED_MSG });
        finished = true;
        break;
      } else if (ev.type === "message_stop") {
        const minutes = full.trim();
        if (minutes) await send("done", { minutes });
        else await send("error", { error: EMPTY_MINUTES_MSG });
        finished = true;
        break;
      }
    }
    if (!finished) await send("error", { error: STREAM_FAILED_MSG });
  } catch (err) {
    console.error(`[minutes-ai] minutes stream failed: ${err && err.name ? err.name : "Error"}`);
    try { await send("error", { error: STREAM_FAILED_MSG }); } catch {}
  } finally {
    try { await writer.close(); } catch {}
  }
}

// SSE のバイト列から、各イベントの data（JSON）をオブジェクトとして順に返す
async function* parseSseEvents(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += value;
    // CRLF / CR を LF に揃える（"\r" がチャンク末尾で切れた場合は次のチャンクで処理する）
    buf = buf.replace(/\r\n|\r(?!$)/g, "\n");
    if (done) buf = buf.replace(/\r$/, "\n");
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = block
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue;
      try {
        yield JSON.parse(data);
      } catch {
        // 壊れたイベントは読み飛ばす
      }
    }
    if (done) return;
  }
}

// 文字起こし → 議事録生成を一括実行
async function handleMinutes(request, origin) {
  const openaiKey = getHeaderKey(request, "x-openai-key");
  const anthropicKey = getHeaderKey(request, "x-anthropic-key");
  if (!openaiKey) {
    return json({ error: "OpenAI APIキーが指定されていません。設定画面でキーを入力してください。" }, 401, origin);
  }
  if (!anthropicKey) {
    return json({ error: "Anthropic APIキーが指定されていません。設定画面でキーを入力してください。" }, 401, origin);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: "音声ファイルの読み取りに失敗しました。multipart/form-data 形式で送信してください。" }, 400, origin);
  }

  const file = form.get("file");
  if (!file || typeof file === "string") {
    return json({ error: "音声ファイルが添付されていません。" }, 400, origin);
  }

  const validation = validateFile(file);
  if (validation) return json({ error: validation }, 400, origin);

  const transcript = await callWhisper(file, openaiKey, form.get("language"));
  if (transcript.error) return json({ error: transcript.error }, transcript.status, origin);

  // 議事録生成とアクションアイテム抽出はどちらも文字起こし結果のみに依存するので並列に実行する。
  // 失敗時の扱いは直列実行時と同じ：議事録生成の失敗（例外含む）を優先して返し、
  // 抽出の失敗（エラー応答）は空配列にフォールバックする。抽出側の例外は 500 になる。
  const [minutesRes, extractRes] = await Promise.allSettled([
    callClaude(transcript.text, anthropicKey, form.get("model")),
    callClaudeActionItems(transcript.text, anthropicKey, form.get("model")),
  ]);
  if (minutesRes.status === "rejected") throw minutesRes.reason;
  const result = minutesRes.value;
  if (result.error) return json({ error: result.error }, result.status, origin);
  if (extractRes.status === "rejected") throw extractRes.reason;
  const extracted = extractRes.value;

  return json(
    {
      transcript: transcript.text,
      minutes: result.markdown,
      action_items: extracted.action_items || [],
    },
    200,
    origin
  );
}

// 文字起こし or 議事録テキストから、アクションアイテムを構造化抽出する
async function handleExtract(request, origin) {
  const anthropicKey = getHeaderKey(request, "x-anthropic-key");
  if (!anthropicKey) {
    return json({ error: "Anthropic APIキーが指定されていません。設定画面でキーを入力してください。" }, 401, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "リクエスト形式が不正です。JSON で送信してください。" }, 400, origin);
  }

  // transcript を優先し、無ければ minutes（議事録 Markdown）を使う
  const text = ((body.transcript || body.minutes) || "").trim();
  if (!text) {
    return json({ error: "抽出対象のテキストが空です。transcript または minutes を指定してください。" }, 400, origin);
  }

  const extracted = await callClaudeActionItems(text, anthropicKey, body.model);
  if (extracted.error) return json({ error: extracted.error }, extracted.status, origin);

  // JSON パースに失敗した場合でも、生レスポンスを添えつつ action_items は空配列で返す
  if (extracted.parseError) {
    return json({ action_items: [], raw: extracted.raw }, 200, origin);
  }

  return json({ action_items: extracted.action_items }, 200, origin);
}

// 議事録＋アクションアイテムを Notion へ保存し、Slack へ通知する。
// トークン・Webhook URL はリクエストボディで受け取り、Worker には保存しない（BYOK）。
async function handleNotify(request, origin) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "リクエスト形式が不正です。JSON で送信してください。" }, 400, origin);
  }

  const minutes = (body.minutes || "").trim();
  // null など オブジェクトでない要素は整形時に TypeError になるため落とす
  const actionItems = Array.isArray(body.action_items)
    ? body.action_items.filter((it) => it !== null && typeof it === "object" && !Array.isArray(it))
    : [];
  const title = (body.title || "").trim() || "議事録";
  const notion = body.notion || {};
  const slack = body.slack || {};

  if (!minutes && actionItems.length === 0) {
    return json({ error: "送信する議事録またはアクションアイテムがありません。" }, 400, origin);
  }
  if (!notion.enabled && !slack.enabled) {
    return json({ error: "Notion・Slack のいずれも有効になっていません。設定をご確認ください。" }, 400, origin);
  }

  const result = {};

  // 1) Notion へページ作成
  if (notion.enabled) {
    if (!notion.token || !notion.database_id) {
      result.notion_ok = false;
      result.notion_error = "Notion の Token またはデータベース ID が未設定です。";
    } else {
      const r = await callNotionCreatePage(notion.token, notion.database_id, title, minutes, actionItems);
      Object.assign(result, r);
    }
  }

  // 2) Slack へ通知（Notion の成否に関わらず継続）
  if (slack.enabled) {
    if (!slack.webhook_url) {
      result.slack_ok = false;
      result.slack_error = "Slack の Webhook URL が未設定です。";
    } else {
      const r = await callSlackWebhook(slack.webhook_url, title, actionItems);
      Object.assign(result, r);
    }
  }

  return json(result, 200, origin);
}

// M-2: 議事録の保存・閲覧は提供しない（BYOK の性質を維持するため Worker に議事録を残さない）。
// 404 ではなく 410 を返し、意図的に提供していないことを示す。リクエストボディは読まない。
function storageNotProvided(origin) {
  return json(
    { error: "議事録の保存機能は提供していません。議事録を残す場合は Notion 連携（/notify）をご利用ください。" },
    410,
    origin
  );
}

/* ----------------------------- 外部API呼び出し ----------------------------- */

async function callWhisper(file, openaiKey, language) {
  const upstream = new FormData();
  upstream.append("file", file, file.name || "audio");
  upstream.append("model", WHISPER_MODEL);
  if (language) upstream.append("language", language);

  let resp;
  try {
    resp = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${openaiKey}` },
      body: upstream,
    });
  } catch (e) {
    return { error: "文字起こしAPIへの接続に失敗しました。時間をおいて再度お試しください。", status: 502 };
  }

  if (!resp.ok) {
    const msg = await safeErrorMessage(resp);
    if (resp.status === 401) {
      return { error: "OpenAI APIキーが無効です。キーを確認してください。", status: 401 };
    }
    if (resp.status === 429) {
      return { error: "OpenAI APIのレート制限または残高不足です。アカウントをご確認ください。", status: 429 };
    }
    return { error: `文字起こしに失敗しました（${resp.status}）: ${msg}`, status: 502 };
  }

  const data = await resp.json();
  return { text: data.text || "" };
}

// Anthropic Messages API を 1 回呼び、テキストブロックを連結して返す。
// labels.connect: 接続失敗時のメッセージ / labels.failure: その他の失敗時の接頭辞
// 戻り値: { text } または { error, status }
async function callAnthropicMessages(prompt, anthropicKey, model, labels) {
  let resp;
  try {
    resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: anthropicHeaders(anthropicKey),
      body: JSON.stringify(anthropicBody(prompt, model)),
    });
  } catch (e) {
    return { error: labels.connect, status: 502 };
  }

  if (!resp.ok) return anthropicErrorResult(resp, labels);

  const data = await resp.json();
  const text = (data.content || [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
  return { text };
}

function anthropicHeaders(anthropicKey) {
  return {
    "content-type": "application/json",
    "x-api-key": anthropicKey,
    "anthropic-version": ANTHROPIC_VERSION,
  };
}

function anthropicBody(prompt, model) {
  return {
    model: model || CLAUDE_MODEL,
    max_tokens: 4096,
    messages: [{ role: "user", content: prompt }],
  };
}

// Anthropic のエラー応答を { error, status } に変換する（エラー文は日本語）
async function anthropicErrorResult(resp, labels) {
  const msg = await safeErrorMessage(resp);
  if (resp.status === 401) {
    return { error: "Anthropic APIキーが無効です。キーを確認してください。", status: 401 };
  }
  if (resp.status === 429) {
    return { error: "Anthropic APIのレート制限です。時間をおいて再度お試しください。", status: 429 };
  }
  return { error: `${labels.failure}（${resp.status}）: ${msg}`, status: 502 };
}

async function callClaude(transcript, anthropicKey, model) {
  const r = await callAnthropicMessages(buildMinutesPrompt(transcript), anthropicKey, model, MINUTES_LABELS);
  if (r.error) return r;
  if (!r.text) {
    return { error: EMPTY_MINUTES_MSG, status: 502 };
  }
  return { markdown: r.text };
}

// テキストからアクションアイテムを抽出し、JSON 配列にパースして返す。
// 戻り値: { action_items } / { error, status } / { parseError: true, raw, action_items: [] }
async function callClaudeActionItems(text, anthropicKey, model) {
  const r = await callAnthropicMessages(buildActionItemsPrompt(text), anthropicKey, model, {
    connect: "アクションアイテム抽出APIへの接続に失敗しました。時間をおいて再度お試しください。",
    failure: "アクションアイテムの抽出に失敗しました",
  });
  if (r.error) return r;
  const rawText = r.text;

  const parsed = parseActionItems(rawText);
  if (!parsed) {
    // パース失敗：生レスポンスを添えつつ空配列で返す
    return { parseError: true, raw: rawText, action_items: [] };
  }
  return { action_items: parsed };
}

function buildActionItemsPrompt(text) {
  return `以下のテキストからアクションアイテムを抽出し、必ずJSON配列のみで返してください。
前置き・解説・Markdownコードブロックは一切含めないこと。
出力フォーマット（JSON配列）:
[
{
"id": 1,
"assignee": "田中さん",      // 担当者（不明な場合は"未定"）
"task": "議事録を共有する",   // タスク内容
"due": "2024-07-05",        // 期限（ISO形式。不明な場合はnull）
"due_label": "7月5日まで",   // 期限の表示用文字列（不明な場合は"期限未定"）
"priority": "high"          // high / medium / low（文脈から推定）
}
]
テキスト:
"""
${text}
"""`;
}

/* ----------------------------- Notion / Slack ----------------------------- */

const NOTION_VERSION = "2022-06-28";
const NOTION_BLOCK_LIMIT = 2000; // paragraph の rich_text 1 ブロックあたりの文字上限

// 議事録本文＋アクションアイテムを Notion データベースにページとして作成する。
// 戻り値: { notion_ok: true, notion_page_url } または { notion_ok: false, notion_error }
async function callNotionCreatePage(token, databaseId, title, minutes, actionItems) {
  const headers = {
    "content-type": "application/json",
    Authorization: `Bearer ${token}`,
    "Notion-Version": NOTION_VERSION,
  };

  // タイトルプロパティ名は DB により "Name" / "タイトル" などと異なるため、
  // GET /v1/databases/:id で type が "title" のプロパティ名を事前に取得する。
  const prop = await fetchNotionTitleProperty(databaseId, headers);
  if (prop.error) return { notion_ok: false, notion_error: prop.error };

  const payload = {
    parent: { database_id: databaseId },
    properties: {
      [prop.name]: {
        title: [{ text: { content: title.slice(0, NOTION_BLOCK_LIMIT) } }],
      },
    },
    children: buildNotionChildren(minutes, actionItems),
  };

  let resp;
  try {
    resp = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
  } catch (e) {
    return { notion_ok: false, notion_error: "Notion API への接続に失敗しました。時間をおいて再度お試しください。" };
  }

  if (resp.ok) {
    const data = await resp.json().catch(() => ({}));
    return { notion_ok: true, notion_page_url: data.url || "" };
  }

  const msg = await safeErrorMessage(resp);
  if (resp.status === 401) {
    return { notion_ok: false, notion_error: "Notion のトークンが無効です。インテグレーション設定をご確認ください。" };
  }
  return { notion_ok: false, notion_error: `Notion への保存に失敗しました（${resp.status}）: ${msg}` };
}

// データベースのスキーマからタイトルプロパティ名を取得する。
// 戻り値: { name } または { error }
async function fetchNotionTitleProperty(databaseId, headers) {
  let resp;
  try {
    resp = await fetch(`https://api.notion.com/v1/databases/${encodeURIComponent(databaseId)}`, {
      method: "GET",
      headers,
    });
  } catch (e) {
    return { error: "Notion API への接続に失敗しました。時間をおいて再度お試しください。" };
  }

  if (!resp.ok) {
    const msg = await safeErrorMessage(resp);
    if (resp.status === 401) {
      return { error: "Notion のトークンが無効です。インテグレーション設定をご確認ください。" };
    }
    if (resp.status === 404) {
      return { error: "Notion のデータベースが見つかりません。データベース ID と、インテグレーションへの共有設定をご確認ください。" };
    }
    return { error: `Notion のデータベース情報の取得に失敗しました（${resp.status}）: ${msg}` };
  }

  const data = await resp.json().catch(() => ({}));
  const props = (data && data.properties) || {};
  const name = Object.keys(props).find((k) => props[k] && props[k].type === "title");
  if (!name) {
    return { error: "Notion のデータベースにタイトルプロパティが見つかりませんでした。" };
  }
  return { name };
}

// 議事録本文を paragraph ブロック（2000 文字ごとに分割）に、
// アクションアイテムを heading_2 ＋ bulleted_list_item に変換する。
function buildNotionChildren(minutes, actionItems) {
  const children = [];

  if (minutes) {
    for (const chunk of splitText(minutes, NOTION_BLOCK_LIMIT)) {
      children.push({
        object: "block",
        type: "paragraph",
        paragraph: {
          rich_text: [{ type: "text", text: { content: chunk } }],
        },
      });
    }
  }

  children.push({
    object: "block",
    type: "heading_2",
    heading_2: {
      rich_text: [{ type: "text", text: { content: "✅ アクションアイテム" } }],
    },
  });

  if (actionItems.length === 0) {
    children.push({
      object: "block",
      type: "paragraph",
      paragraph: {
        rich_text: [{ type: "text", text: { content: "アクションアイテムはありませんでした。" } }],
      },
    });
  } else {
    for (const it of actionItems) {
      children.push({
        object: "block",
        type: "bulleted_list_item",
        bulleted_list_item: {
          rich_text: [{ type: "text", text: { content: formatActionItemLine(it).slice(0, NOTION_BLOCK_LIMIT) } }],
        },
      });
    }
  }

  // Notion API は 1 リクエストあたり children 100 ブロックまで
  return children.slice(0, 100);
}

// `[priority] assignee：task（due_label）` 形式の 1 行文字列を組み立てる
function formatActionItemLine(it) {
  const priority = it.priority || "medium";
  const assignee = it.assignee || "未定";
  const task = it.task || "";
  const dueLabel = it.due_label || "期限未定";
  return `[${priority}] ${assignee}：${task}（${dueLabel}）`;
}

// 文字列を maxLen ごとに分割する（空文字なら空配列）
function splitText(text, maxLen) {
  const out = [];
  for (let i = 0; i < text.length; i += maxLen) {
    out.push(text.slice(i, i + maxLen));
  }
  return out;
}

const SLACK_MAX_ITEMS = 30; // 通知本文に載せるアクションアイテムの上限
const SLACK_MAX_LINE = 300; // 1 行（タイトル・アイテム）あたりの文字数上限

// Slack の mrkdwn 制御文字をエスケープする。<!channel> / <!here> / <@U…> / <!subteam^…> などの
// メンションやリンク記法は < > で始まるため、これで無効化される。
function escapeSlackText(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function slackLine(text) {
  const s = String(text);
  return escapeSlackText(s.length > SLACK_MAX_LINE ? `${s.slice(0, SLACK_MAX_LINE)}…` : s);
}

// Slack 通知の本文を組み立てる。利用者・LLM 由来の文字列はすべてエスケープする。
function buildSlackText(title, actionItems) {
  const lines = [];
  lines.push("📝 議事録が生成されました");
  if (title) lines.push(slackLine(title));
  lines.push(`✅ アクションアイテム（${actionItems.length}件）`);
  lines.push("");
  if (actionItems.length === 0) {
    lines.push("アクションアイテムはありませんでした。");
  } else {
    for (const it of actionItems.slice(0, SLACK_MAX_ITEMS)) {
      lines.push(slackLine(formatActionItemLine(it)));
    }
    if (actionItems.length > SLACK_MAX_ITEMS) {
      lines.push(`…ほか ${actionItems.length - SLACK_MAX_ITEMS} 件（全件は議事録をご確認ください）`);
    }
  }
  lines.push("");
  lines.push("minutes-ai により自動生成");
  return lines.join("\n");
}

// Slack Incoming Webhook へシンプルな text 形式で通知する。
// 戻り値: { slack_ok: true } または { slack_ok: false, slack_error }
async function callSlackWebhook(webhookUrl, title, actionItems) {
  const text = buildSlackText(title, actionItems);

  // SSRF 対策: webhook_url を検証してから送信する（内部/予約IP・リダイレクト再検証・
  // サイズ上限・タイムアウトは safeFetch 側で担保）。
  let resp;
  try {
    resp = await safeFetch(
      webhookUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      },
      { timeoutMs: 5000, maxBytes: 1024 * 1024 }
    );
  } catch (e) {
    if (e instanceof SsrfError) {
      return { slack_ok: false, slack_error: `許可されていない Webhook URL です：${e.message}` };
    }
    return { slack_ok: false, slack_error: "Slack への接続に失敗しました。Webhook URL をご確認ください。" };
  }

  if (!resp.ok) {
    return {
      slack_ok: false,
      slack_error: `Slack への通知に失敗しました（${resp.status}）: ${(resp.text || "").slice(0, 300)}`,
    };
  }
  return { slack_ok: true };
}

function buildMinutesPrompt(transcript) {
  return `あなたは優秀な議事録作成アシスタントです。
以下は会議の文字起こしテキストです。これを読み、構造化された議事録を Markdown 形式で作成してください。

# 出力ルール
- 必ず下記のフォーマットに厳密に従うこと。
- 文字起こしの言語（日本語/英語）に関わらず、議事録は文字起こしと同じ言語で作成すること。
- 推測で事実を作らないこと。情報が無いセクションは「（該当なし）」と書くか、参加者など推定困難なものは省略してよい。
- アクションアイテムは可能な限り「誰が・何を・いつまでに」の形式にすること。
- 出力は議事録の Markdown 本文のみとし、前置きや解説は含めないこと。

# 出力フォーマット
# 会議議事録
日時：[生成日時 — "{{DATE}}" を使用]

## 参加者
（文字起こしから推定できる場合のみ記載。不明な場合は省略）

## 議題・話し合われた内容
（要点を箇条書き）

## 決定事項
（明確に決まったことを箇条書き）

## アクションアイテム
（誰が・何を・いつまでに、の形式で）

## 次回会議
（言及があれば記載）

---
*この議事録はAIにより自動生成されました*

# 文字起こしテキスト
"""
${transcript}
"""`.replace("{{DATE}}", formatJstDisplay());
}

/* ----------------------------- ユーティリティ ----------------------------- */

function validateFile(file) {
  const name = file.name || "";
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return `非対応のファイル形式です。対応形式: ${ALLOWED_EXTENSIONS.join(" / ")}`;
  }
  if (typeof file.size === "number" && file.size > MAX_FILE_SIZE) {
    return "ファイルサイズが上限（25MB）を超えています。短く分割するか圧縮してください。";
  }
  return null;
}

function getHeaderKey(request, headerName) {
  const v = request.headers.get(headerName);
  return v ? v.trim() : "";
}

/* ----------------------------- レート制限設定 ----------------------------- */

// エンドポイントごとの上限（1分あたり）。null なら制限しない（health / preflight）。
// limit: テナント（APIキー）単位 / ipLimit: IP 単位（NAT 配下の複数ユーザーを考慮し緩め）。
function rateLimitConfig(method, path) {
  if (method === "OPTIONS") return null;
  if (path === "/health") return null;
  // 文字起こし + AI 呼び出しを伴う最も高コストな経路
  if (path === "/transcribe" || path === "/minutes") {
    return { name: "heavy", limit: 10, ipLimit: 20, windowMs: 60_000 };
  }
  // AI 呼び出しを伴う経路
  if (path === "/generate" || path === "/extract") {
    return { name: "ai", limit: 20, ipLimit: 40, windowMs: 60_000 };
  }
  // 外部送信（Notion/Slack）を伴う経路
  if (path === "/notify") {
    return { name: "notify", limit: 20, ipLimit: 40, windowMs: 60_000 };
  }
  // その他（/save・GET /minutes/:id 等）
  return { name: "default", limit: 60, ipLimit: 120, windowMs: 60_000 };
}

// レート制限のキー材料（IP と、APIキーのハッシュ由来テナント）を取り出す。
// 生のAPIキーは保存・ログしない。ハッシュ化した値のみをキーに使う。
async function rateLimitKeyParts(request) {
  const ip =
    request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";
  const keyMaterial =
    getHeaderKey(request, "x-anthropic-key") || getHeaderKey(request, "x-openai-key");
  const tenant = keyMaterial ? await sha256hex(keyMaterial) : "anon";
  return { ip, tenant };
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const bytes = new Uint8Array(buf);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex.slice(0, 32); // 前半 128bit で十分（衝突耐性・鍵材料の秘匿）
}

// ログ用に例外を 1 行の文字列にする。リクエストヘッダーの API キーと、
// キーらしき文字列（sk-...）は伏せ字にする。
function describeError(err, request) {
  let text = err && err.name ? `${err.name}: ${err.message}` : String(err);
  const secrets = [getHeaderKey(request, "x-openai-key"), getHeaderKey(request, "x-anthropic-key")];
  for (const s of secrets) {
    if (s) text = text.split(s).join("[REDACTED]");
  }
  return text.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]").slice(0, 500);
}

async function safeErrorMessage(resp) {
  try {
    const data = await resp.json();
    return (data.error && (data.error.message || data.error.type)) || JSON.stringify(data).slice(0, 300);
  } catch {
    try {
      return (await resp.text()).slice(0, 300);
    } catch {
      return "詳細不明";
    }
  }
}

// ALLOWED_ORIGIN 未設定時に許可するローカル開発用オリジン（http://localhost:* / http://127.0.0.1:*）
const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

// 応答に付ける Access-Control-Allow-Origin の値を決める。null なら付けない（ブラウザ側で拒否される）。
// - ALLOWED_ORIGIN 設定時（本番）: その値を常に返す
// - 未設定時: "*" には落とさず、リクエストの Origin がローカル開発用オリジンのときだけ反射する
function resolveAllowedOrigin(request, env) {
  if (env && env.ALLOWED_ORIGIN) return env.ALLOWED_ORIGIN;
  const reqOrigin = request.headers.get("origin") || "";
  return LOCAL_DEV_ORIGIN_RE.test(reqOrigin) ? reqOrigin : null;
}

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, x-openai-key, x-anthropic-key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(obj, status, origin, extraHeaders) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
      ...(extraHeaders || {}),
    },
  });
}
