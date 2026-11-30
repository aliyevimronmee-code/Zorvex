/* ZORVEX server: reyting, premium holati, AI ustoz.
   Muhit o'zgaruvchilari (Render'da Environment bo'limiga yoziladi):
   ANTHROPIC_API_KEY  - AI kalit (MAJBURIY, faqat shu yerda saqlanadi)
   AI_MODEL           - ixtiyoriy, standart: claude-sonnet-5-5
   PREMIUM_DEV=true   - SINOV uchun: hamma premium bo'ladi. To'lov ulangach o'chiring!  */
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, "data.json");
const MODEL = process.env.AI_MODEL || "claude-sonnet-5-5";
const DEV = process.env.PREMIUM_DEV === "true";

/* ---------- Oddiy fayl bazasi ---------- */
let db = { players: {}, premium: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch (e) {}
let timer = null;
function save() {
  clearTimeout(timer);
  timer = setTimeout(() => fs.writeFile(DB_FILE, JSON.stringify(db), () => {}), 1000);
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "20kb" }));

/* ---------- Foydalanuvchi ID (cookie) ---------- */
app.use((req, res, next) => {
  const m = /(?:^|;\s*)zid=([a-f0-9]{24})/.exec(req.headers.cookie || "");
  let id = m && m[1];
  if (!id) {
    id = crypto.randomBytes(12).toString("hex");
    res.setHeader("Set-Cookie",
      `zid=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${req.secure ? "; Secure" : ""}`);
  }
  req.uid = id;
  next();
});

/* ---------- So'rovlar sonini cheklash ---------- */
const hits = new Map();
function limit(max, windowMs) {
  return (req, res, next) => {
    const k = req.uid + req.path, now = Date.now();
    const h = hits.get(k);
    if (!h || now > h.reset) { hits.set(k, { n: 1, reset: now + windowMs }); return next(); }
    if (++h.n > max) return res.status(429).json({ message: "Juda ko‘p so‘rov, biroz kuting." });
    next();
  };
}
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (n > v.reset) hits.delete(k); }, 60000);

const isPremium = uid => DEV || (db.premium[uid] || 0) > Date.now();

/* ---------- Reyting ---------- */
app.get("/api/leaderboard", (req, res) => {
  const players = Object.values(db.players)
    .sort((a, b) => b.xp - a.xp)
    .slice(0, 50)
    .map(p => ({ name: p.name, xp: p.xp }));
  res.json({ players });
});

app.post("/api/score", limit(30, 60000), (req, res) => {
  const name = String(req.body.name || "").replace(/[<>&"']/g, "").trim().slice(0, 20);
  const xp = Math.floor(Number(req.body.xp));
  if (name.length < 2 || !Number.isFinite(xp) || xp < 0) return res.status(400).json({ message: "Noto‘g‘ri ma'lumot" });

  const prev = db.players[req.uid];
  /* Soxtalashtirishga qarshi: bitta so'rovda ko'pi bilan +300 XP o'sishi mumkin.
     To'liq himoya uchun XP'ni brauzer emas, server hisoblashi kerak. */
  const safe = prev ? Math.min(xp, prev.xp + 300) : Math.min(xp, 300);
  db.players[req.uid] = { name, xp: Math.max(safe, prev ? Math.min(prev.xp, safe) : 0), updated: Date.now() };
  save();
  res.json({ ok: true });
});

/* ---------- Premium ---------- */
app.get("/api/premium-status", (req, res) => res.json({ premium: isPremium(req.uid) }));

/* Click to'lovi: merchant ma'lumotlari olingach shu yerga ulanadi.
   Click tasdiqlagandan keyingina db.premium[uid] = Date.now() + 30*86400000 qo'yiladi. */
app.post("/api/create-click-payment", (req, res) => {
  res.status(501).json({ message: "Click hali sozlanmagan" });
});

/* ---------- AI ustoz ---------- */
const SYSTEM = "You are a friendly English teacher for learners from Uzbekistan and other countries. " +
  "Reply in simple English (B1 level) in at most 4 short sentences. " +
  "If the student makes a mistake, give the corrected sentence first, then a one-line explanation. " +
  "Then ask one short follow-up question to keep the conversation going.";

app.post("/api/ai-teacher", limit(10, 60000), async (req, res) => {
  if (!isPremium(req.uid)) return res.status(403).json({ message: "Premium kerak" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ message: "AI kalit sozlanmagan" });

  const text = String(req.body.message || "").trim().slice(0, 1000);
  if (!text) return res.status(400).json({ message: "Bo‘sh xabar" });

  const history = (Array.isArray(req.body.history) ? req.body.history : [])
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-10)
    .map(m => ({ role: m.role, content: m.content.slice(0, 1000) }));
  /* Anthropic: xabarlar user bilan boshlanib, navbatma-navbat kelishi kerak */
  const msgs = [];
  for (const m of history) {
    if (!msgs.length && m.role !== "user") continue;
    if (msgs.length && msgs[msgs.length - 1].role === m.role) msgs[msgs.length - 1] = m; else msgs.push(m);
  }
  if (msgs.length && msgs[msgs.length - 1].role === "user" && msgs[msgs.length - 1].content === text) msgs.pop();
  if (msgs.length && msgs[msgs.length - 1].role === "user") msgs.pop();
  msgs.push({ role: "user", content: text });

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({ model: MODEL, max_tokens: 400, system: SYSTEM, messages: msgs })
    });
    const data = await r.json();
    if (!r.ok) { console.error("AI error:", data); return res.status(502).json({ message: "AI xatosi" }); }
    const reply = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("\n").trim();
    res.json({ reply });
  } catch (e) {
    console.error(e);
    res.status(502).json({ message: "AI bilan aloqa yo‘q" });
  }
});

/* ---------- Sayt fayllari ---------- */
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/ielts.html", (req, res) => res.sendFile(path.join(__dirname, "ielts.html")));

app.listen(PORT, () => console.log("ZORVEX server http://localhost:" + PORT));
