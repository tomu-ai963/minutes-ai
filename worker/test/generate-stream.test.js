// /generate の "stream": true（SSE）を固定する。
import { describe, it, expect, vi, afterEach } from "vitest";
import worker from "../src/index.js";
import { jsonReq, mockFetch, jsonResponse, anthropicText } from "./helpers.js";

const KEY = "test-anthropic-key";

afterEach(() => {
  vi.restoreAllMocks();
});

function generate(body) {
  return worker.fetch(
    jsonReq("/generate", { headers: { "x-anthropic-key": KEY, origin: "http://localhost:5173" }, body }),
    {}
  );
}

// Anthropic のストリーミング応答。chunks は文字列の配列（区切り位置をテストで制御する）
function anthropicStream(chunks) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const delta = (text) => ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
const START = ev("message_start", { message: { id: "msg_1" } }) +
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
const END = ev("content_block_stop", { index: 0 }) +
  ev("message_delta", { delta: { stop_reason: "end_turn" } }) +
  ev("message_stop", {});

function anthropicRoute(handler) {
  return (url, init) => (url === "https://api.anthropic.com/v1/messages" ? handler(init) : undefined);
}

// 応答の SSE を [{ event, data }] に分解する
async function readSse(res) {
  const text = await res.text();
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((l) => l.startsWith("event: ")).slice(7);
      const data = JSON.parse(lines.find((l) => l.startsWith("data: ")).slice(6));
      return { event, data };
    });
}

describe("POST /generate stream", () => {
  it("relays text deltas and finishes with the full minutes", async () => {
    let sent;
    mockFetch(anthropicRoute((init) => ((sent = JSON.parse(init.body)), anthropicStream([START, delta("# 会議"), delta("議事録\n本文"), END]))));
    const res = await generate({ transcript: "文字起こし", stream: true });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(sent.stream).toBe(true);
    expect(sent.max_tokens).toBe(4096);
    expect(sent.model).toBe("claude-sonnet-4-6");
    expect(sent.messages[0].content).toContain("議事録作成アシスタント");

    const events = await readSse(res);
    expect(events).toEqual([
      { event: "delta", data: { text: "# 会議" } },
      { event: "delta", data: { text: "議事録\n本文" } },
      { event: "done", data: { minutes: "# 会議議事録\n本文" } },
    ]);
  });

  it("handles events split across chunks and CRLF line endings", async () => {
    const raw = (START + delta("あいう") + delta("えお") + END).replace(/\n/g, "\r\n");
    const chunks = [];
    for (let i = 0; i < raw.length; i += 7) chunks.push(raw.slice(i, i + 7));
    mockFetch(anthropicRoute(() => anthropicStream(chunks)));
    const events = await readSse(await generate({ transcript: "x", stream: true }));
    expect(events.map((e) => e.event)).toEqual(["delta", "delta", "done"]);
    expect(events.at(-1).data.minutes).toBe("あいうえお");
  });

  it("returns the same JSON error as non-streaming when Anthropic rejects the key", async () => {
    mockFetch(anthropicRoute(() => jsonResponse({ error: { type: "authentication_error" } }, 401)));
    const res = await generate({ transcript: "x", stream: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ error: "Anthropic APIキーが無効です。キーを確認してください。" });
  });

  it("returns 429 JSON on rate limit before streaming", async () => {
    mockFetch(anthropicRoute(() => jsonResponse({ error: { type: "rate_limit_error" } }, 429)));
    const res = await generate({ transcript: "x", stream: true });
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe("Anthropic APIのレート制限です。時間をおいて再度お試しください。");
  });

  it("returns 502 JSON when the connection fails", async () => {
    mockFetch(anthropicRoute(() => Promise.reject(new TypeError("network"))));
    const res = await generate({ transcript: "x", stream: true });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe("議事録生成APIへの接続に失敗しました。時間をおいて再度お試しください。");
  });

  it("emits a Japanese error event on a mid-stream error without leaking details", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const errEv = ev("error", { error: { type: "overloaded_error", message: "Overloaded secret detail" } });
    mockFetch(anthropicRoute(() => anthropicStream([START, delta("途中"), errEv])));
    const res = await generate({ transcript: "x", stream: true });
    const text = await res.clone().text();
    expect(text).not.toContain("Overloaded secret detail");
    const events = await readSse(res);
    expect(events.at(-1)).toEqual({ event: "error", data: { error: "議事録の生成中にエラーが発生しました。もう一度お試しください。" } });
  });

  it("emits an error event when the stream ends without message_stop", async () => {
    mockFetch(anthropicRoute(() => anthropicStream([START, delta("途中")])));
    const events = await readSse(await generate({ transcript: "x", stream: true }));
    expect(events.at(-1).event).toBe("error");
  });

  it("emits an error event when the output is empty", async () => {
    mockFetch(anthropicRoute(() => anthropicStream([START, END])));
    const events = await readSse(await generate({ transcript: "x", stream: true }));
    expect(events).toEqual([{ event: "error", data: { error: "議事録の生成結果が空でした。もう一度お試しください。" } }]);
  });

  it("keeps the non-streaming response when stream is not true", async () => {
    let sent;
    mockFetch(anthropicRoute((init) => ((sent = JSON.parse(init.body)), anthropicText("# 会議議事録"))));
    const res = await generate({ transcript: "x", stream: "true" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ minutes: "# 会議議事録" });
    expect(sent.stream).toBeUndefined();
  });
});
