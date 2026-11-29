# CLAUDE.md — minutes-ai

このファイルは Claude Code（および他のコーディングエージェント）がこのリポジトリで作業する際の指示書です。

## プロジェクトの性質
- **BYOK モデル**：ユーザー自身の API キーを使う。サービス側はキーを保持しない。
- 音声ファイルをアップロード → Whisper で文字起こし → Claude で議事録生成、という一連の流れを提供する。
- 認証は無し（MVP 段階）。

## アーキテクチャ
- **Frontend**：`frontend/`（`index.html` + `app.js` + `style.css` の静的サイト。GitHub Pages で配信）。インライン JS/CSS は置かない（CSP で `script-src 'self'` / `style-src 'self'`、`connect-src` は既定 Worker のみ）。
- **Backend**：`worker/src/index.js`（Cloudflare Workers）。
- **文字起こし**：OpenAI Whisper API（`whisper-1`）。
- **議事録生成**：Anthropic Claude API（既定 `claude-sonnet-4-6`）。
- **ストレージ**：なし。議事録は Worker に保存しない（D1 は使わない。`/save`・`GET /minutes/:id` は常に 410）。残す場合は `/notify` の Notion・Slack 連携を使う。

## 必ず守るルール
1. **APIキーはフロントエンドの localStorage に保存する**こと。サーバー（Worker / D1）には保存しない。
2. **Whisper API へはブラウザから直接アクセスしない**。CORS の問題があるため、必ず Cloudflare Worker 経由でプロキシする。
3. **1リクエストのファイルサイズ上限は 25MB**（Whisper API の制限に合わせる）。フロントとワーカーの両方で検証する。25MB を超える音声はフロントエンドで分割してから送る（下記「25MB を超える音声」。元ファイルの上限は 200MB）。
4. **エラーメッセージはすべて日本語**で表示する。
5. API キーは**リクエストヘッダー**（`x-openai-key` / `x-anthropic-key`）で受け取り、その場の外部 API 呼び出しにのみ使用する。ログにも残さない。
6. **CORS ヘッダーを適切に設定**する。プリフライト（OPTIONS）にも応答する。

## エラーハンドリングの方針
以下を個別に判定して日本語で返す：
- ファイルサイズ超過（25MB 超）
- 非対応形式（mp3/mp4/wav/m4a 以外）
- API キー未指定 / 不正（401）
- レート制限・残高不足（429）

## 議事録の出力フォーマット
`worker/src/index.js` の `buildMinutesPrompt()` が定義するフォーマットを正とする。
見出し構成：会議議事録 / 日時 / 参加者 / 議題・話し合われた内容 / 決定事項 / アクションアイテム / 次回会議。
末尾に `*この議事録はAIにより自動生成されました*` を付ける。

## デプロイ
- Worker：`cd worker && wrangler deploy`
- Frontend：`frontend/` を GitHub Pages で公開する。Worker を変える場合は `frontend/app.js` の `DEFAULT_WORKER_URL` と `frontend/index.html` の CSP `connect-src` を両方書き換える（`?worker=` での設定は廃止）。

## v2 追加機能（2026-06-30）
- `POST /extract`：アクションアイテムのJSON抽出エンドポイント（`buildActionItemsPrompt()` を使用。`transcript` または `minutes` を受け取る）。
- `POST /minutes` レスポンスに `action_items` フィールドを追加（議事録生成後に同じ文字起こしから順次抽出）。
- フロントエンドにアクションアイテムテーブル＋CSVダウンロード機能を追加（優先度バッジ：high=赤 / medium=黄 / low=緑）。
- CSVはBOM付きUTF-8（Excelで直接開けるよう対応）。カラム：`No,担当者,タスク,期限,優先度`。

## v3 追加機能（2026-06-30）
- `POST /notify`：Notion保存＋Slack通知エンドポイント。
  - `notion.enabled=true` → Notion API（`/v1/pages`, `Notion-Version: 2022-06-28`）でページ作成（議事録本文を paragraph に2000文字ごと分割＋アクションアイテムを heading_2「✅ アクションアイテム」＋ bulleted_list_item）。タイトルプロパティ名は `GET /v1/databases/:id` で type が title のプロパティを事前取得する。
  - `slack.enabled=true` → Incoming Webhook にシンプルな text 形式で通知。
  - トークン・Webhook URL はリクエストボディで受け取り、サーバーには保存しない（BYOK）。Notion 失敗時も Slack は継続。
- フロントエンド設定画面に Notion / Slack 連携の ON/OFF 設定（チェックでフィールド表示）を追加。
- 議事録生成後に「📤 Notion & Slackに送る」ボタンで手動送信。Notionページ作成時は `notion_page_url` をリンク表示。

## 文字起こしテキスト入力（2026-11-29）
- フロントエンドの入力欄を「音声ファイル / 文字起こしテキスト」のタブで切り替える。テキストモードは `/generate` と `/extract` を並列に呼ぶ（Worker の変更なし）。失敗時の扱いは `/minutes` と同じ（議事録生成の失敗を優先して表示、抽出の失敗は空配列）。
- テキストモードでは OpenAI APIキー不要。上限 100,000 文字（フロントで検証）。
- .txt / .vtt / .srt を読み込める（2MB まで）。.vtt / .srt はタイムスタンプ付きブロックの本文だけを取り出し、`<v 話者>` は「話者: 発言」にして同じ話者の連続行をまとめる（`subtitleToText()`）。

## 25MB を超える音声（2026-11-29）
- フロントエンドで `OfflineAudioContext.decodeAudioData` により 16kHz モノラルにデコードし、約10分ごと（16bit WAV で約 18.3MB）に分けて `/transcribe` に順に送る。Worker は変更しない（1リクエスト 25MB の検証はそのまま）。
- 区切りは目標時刻の手前 15 秒の範囲で 50ms 単位のエネルギーが最小の箇所（`findSplitPoints()`）。ほぼ無音の区間は送らない（Whisper が無音から存在しない文を返すのを避ける）。
- 文字起こしを結合したあとは、テキスト入力と同じく `/generate`（ストリーミング）と `/extract` を並列に呼ぶ（`generateFromTranscript()`）。
- Worker のレート制限（429・「リクエストが多すぎます」）は 30 秒待って最大 3 回再試行する。OpenAI 側の 429（レート制限・残高不足）は再試行しない。
- 元ファイルは 200MB まで。音声全体をメモリに展開するため、長時間の音声は端末のメモリ次第で失敗することがある。

## 進み具合の表示・ストリーミング・議事録の編集（2026-11-29）
- `POST /generate` に `"stream": true` を付けると SSE（`delta` / `done` / `error`）で返す（`streamMinutes()`）。ストリーム開始前の失敗は非ストリーミング時と同じ JSON エラー。途中の失敗は詳細を返さず日本語の `error` イベントにする（Anthropic のエラー種別のみログに出す）。
- フロントエンドの音声入力は `/minutes` を使わず、`/transcribe` で文字起こし → `generateFromTranscript()`（`/generate` ストリーミング + `/extract`）の順に呼ぶ。段階（文字起こし中 / 議事録を生成中（N 文字）/ アクションアイテムを抽出中）と経過時間を表示し、生成中の議事録を出力欄に流し込む。`/minutes` は API 利用者向けに Worker に残す。
- Worker が SSE を返さない（`content-type` が `text/event-stream` でない）ときは JSON として読む。フロントを先に公開しても旧 Worker で動く。
- 出力欄は `<textarea>`。生成完了後は編集でき、コピー・Markdown ダウンロード・Notion / Slack 送信・送信タイトルは編集後の内容を使う。
