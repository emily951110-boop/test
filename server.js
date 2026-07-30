const express = require("express");
const { DatabaseSync } = require("node:sqlite");
const path = require("path");
const fs = require("fs");
const Anthropic = require("@anthropic-ai/sdk");

const DATA_DIR = path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, "guestbook.db"));
db.exec("PRAGMA journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS guestbook (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

const NAME_MAX = 30;
const MESSAGE_MAX = 200;

// 極簡防洗版：同一 IP 5 秒內只能送出一則留言
const lastPostAt = new Map();
const RATE_LIMIT_MS = 5000;

// 摘要 API 也做極簡防洗版：同一 IP 10 秒內只能觸發一次
const lastSummarizeAt = new Map();
const SUMMARIZE_RATE_LIMIT_MS = 10000;

const anthropic = new Anthropic();

const app = express();
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/messages", (req, res) => {
  const rows = db
    .prepare("SELECT id, name, message, created_at FROM guestbook ORDER BY id DESC LIMIT 200")
    .all();
  res.json(rows);
});

app.post("/api/messages", (req, res) => {
  const ip = req.ip;
  const now = Date.now();
  const last = lastPostAt.get(ip) || 0;
  if (now - last < RATE_LIMIT_MS) {
    return res.status(429).json({ error: "留言太頻繁了，請稍後再試。" });
  }

  let { name, message } = req.body || {};
  if (typeof name !== "string" || typeof message !== "string") {
    return res.status(400).json({ error: "格式錯誤。" });
  }
  name = name.trim();
  message = message.trim();

  if (!name || !message) {
    return res.status(400).json({ error: "名字和留言都不能是空的。" });
  }
  if (name.length > NAME_MAX) {
    return res.status(400).json({ error: `名字最多 ${NAME_MAX} 個字。` });
  }
  if (message.length > MESSAGE_MAX) {
    return res.status(400).json({ error: `留言最多 ${MESSAGE_MAX} 個字。` });
  }

  const info = db
    .prepare("INSERT INTO guestbook (name, message) VALUES (?, ?)")
    .run(name, message);
  const row = db
    .prepare("SELECT id, name, message, created_at FROM guestbook WHERE id = ?")
    .get(info.lastInsertRowid);

  lastPostAt.set(ip, now);
  res.status(201).json(row);
});

app.post("/api/summarize", async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: "伺服器尚未設定 ANTHROPIC_API_KEY。" });
  }

  const ip = req.ip;
  const now = Date.now();
  const last = lastSummarizeAt.get(ip) || 0;
  if (now - last < SUMMARIZE_RATE_LIMIT_MS) {
    return res.status(429).json({ error: "請求太頻繁了，請稍後再試。" });
  }

  const rows = db
    .prepare("SELECT name, message FROM guestbook ORDER BY id DESC LIMIT 200")
    .all();

  if (rows.length === 0) {
    return res.status(400).json({ error: "目前還沒有留言可以總結。" });
  }

  const guestbookText = rows
    .map((row) => `${row.name}：${row.message}`)
    .join("\n");

  try {
    const response = await anthropic.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 200,
      system:
        "你是一個親切的助手。你會讀到一份訪客留言板的留言列表，請用繁體中文寫一句話（約 20-40 字）總結這些留言的整體氛圍或重點。只輸出這一句總結，不要加其他說明或標點以外的內容。",
      messages: [{ role: "user", content: guestbookText }],
    });

    if (response.stop_reason === "refusal") {
      return res.status(502).json({ error: "AI 拒絕產生這次的總結，請稍後再試。" });
    }

    const textBlock = response.content.find((block) => block.type === "text");
    const summary = textBlock ? textBlock.text.trim() : "";

    if (!summary) {
      return res.status(502).json({ error: "AI 沒有回傳有效的總結。" });
    }

    lastSummarizeAt.set(ip, now);
    res.json({ summary });
  } catch (err) {
    console.error("Summarize error:", err);
    res.status(502).json({ error: "呼叫 AI 摘要時發生錯誤，請稍後再試。" });
  }
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
