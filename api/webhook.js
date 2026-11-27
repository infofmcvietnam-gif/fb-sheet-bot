// Chatbot AI cho Fanpage Facebook: đọc Google Sheet, trả lời bằng Gemini (free tier).
// Tính năng: nhớ hội thoại, lọc dòng liên quan trong Sheet, chống trả lời trùng,
// tự im lặng khi nhân viên chat tay / khách đòi gặp nhân viên.
//
// Env bắt buộc : VERIFY_TOKEN, PAGE_TOKEN, GEMINI_API_KEY, SHEET_ID
// Env tuỳ chọn : SHEET_GID (mặc định 0), MODEL, PAUSE_HUMAN_MIN (120), PAUSE_HANDOFF_MIN (360),
//                UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (hoặc KV_REST_API_URL + KV_REST_API_TOKEN)
//                -> không có Redis thì bot vẫn chạy nhưng bộ nhớ chỉ là best-effort.

const { VERIFY_TOKEN, PAGE_TOKEN, GEMINI_API_KEY, SHEET_ID, SHEET_GID = "0" } = process.env;
const MODEL = process.env.MODEL || "gemini-2.5-flash";
const PAUSE_HUMAN = (+process.env.PAUSE_HUMAN_MIN || 120) * 60;
const PAUSE_HANDOFF = (+process.env.PAUSE_HANDOFF_MIN || 360) * 60;
const R_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const R_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

const HANDOFF_RE = /(nhan vien|tu van vien|gap nguoi|nguoi that|hotline|khieu nai|gap admin|gap quan ly)/;
const STOP = new Set("la va cua cho toi minh ban shop co khong the nao gi a ah oi nhe nha duoc voi cac nhung mot nay do thi hay can muon xin hoi".split(" "));

// ---------- Bộ nhớ: Redis (nếu có) hoặc RAM ----------
const mem = new Map();
async function redis(cmd) {
  const r = await fetch(R_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${R_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(cmd),
  });
  return (await r.json()).result;
}
async function kvGet(k) {
  if (R_URL) return redis(["GET", k]);
  const v = mem.get(k);
  return v && v.exp > Date.now() ? v.val : null;
}
async function kvSet(k, val, ttl, nx = false) {
  if (R_URL) {
    const cmd = ["SET", k, val, "EX", ttl];
    if (nx) cmd.push("NX");
    return redis(cmd);
  }
  const cur = mem.get(k);
  if (nx && cur && cur.exp > Date.now()) return null;
  mem.set(k, { val, exp: Date.now() + ttl * 1000 });
  return "OK";
}

// ---------- Sheet: đọc CSV, cache 5 phút, lọc dòng liên quan ----------
const norm = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").toLowerCase();

function parseCSV(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = ""; rows.push(row); row = [];
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

let cache = { t: 0, rows: null };
async function getRows() {
  if (cache.rows && Date.now() - cache.t < 5 * 60 * 1000) return cache.rows;
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&gid=${SHEET_GID}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error("Không đọc được Sheet: " + r.status);
  cache = { t: Date.now(), rows: parseCSV(await r.text()) };
  return cache.rows;
}

function retrieve(rows, query) {
  const header = rows[0] || [];
  const body = rows.slice(1);
  const fmt = (r) => r.map((v, i) => (header[i] ? `${header[i]}: ${v}` : v)).filter((x) => x.trim()).join(" | ");
  const all = body.map(fmt);
  if (all.join("\n").length <= 20000) return all.join("\n"); // Sheet nhỏ: gửi hết
  const raw = body.map((r) => r.join(" ")); // chấm điểm theo giá trị, không tính tên cột

  const tokens = [...new Set(norm(query).split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !STOP.has(t)))];
  const scored = all
    .map((line, i) => {
      const n = norm(raw[i]);
      return { line, score: tokens.reduce((s, t) => s + (n.includes(t) ? t.length : 0), 0) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 15)
    .map((x) => x.line);
  return (scored.length ? scored : all.slice(0, 30)).join("\n").slice(0, 30000);
}

// ---------- Gemini ----------
async function askAI(history, question, data) {
  const contents = [];
  for (const m of [...history, { role: "user", text: question }]) {
    const role = m.role === "user" ? "user" : "model";
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts[0].text += "\n" + m.text;
    else contents.push({ role, parts: [{ text: m.text }] });
  }
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{
            text:
              "Bạn là trợ lý chăm sóc khách hàng của fanpage. Trả lời ngắn gọn, thân thiện, bằng ngôn ngữ của khách (mặc định tiếng Việt). " +
              "Chỉ dùng thông tin trong DỮ LIỆU bên dưới. Nếu không có thông tin hoặc không chắc, nói sẽ nhờ nhân viên liên hệ lại, tuyệt đối không bịa giá hay chính sách. " +
              "Không dùng markdown.\n\nDỮ LIỆU:\n" + data,
          }],
        },
        contents,
        generationConfig: { maxOutputTokens: 500, temperature: 0.3 },
      }),
    }
  );
  const j = await r.json();
  return j.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
    "Xin lỗi, hiện mình chưa trả lời được. Nhân viên sẽ liên hệ bạn sớm.";
}

// ---------- Facebook ----------
const GRAPH = () => `https://graph.facebook.com/v21.0/me/messages?access_token=${PAGE_TOKEN}`;
const fb = (payload) =>
  fetch(GRAPH(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
const typing = (psid) => fb({ recipient: { id: psid }, sender_action: "typing_on" });
const send = (psid, text) =>
  fb({ recipient: { id: psid }, messaging_type: "RESPONSE", message: { text: text.slice(0, 1900), metadata: "bot" } });

// ---------- Handler ----------
async function handleEvent(ev) {
  const m = ev.message;
  if (!m) return;

  // Echo = tin Page gửi đi. Không có metadata "bot" => nhân viên chat tay => bot im lặng một lúc.
  if (m.is_echo) {
    if (m.metadata !== "bot" && ev.recipient?.id) await kvSet(`p:${ev.recipient.id}`, "1", PAUSE_HUMAN);
    return;
  }
  if (!m.text) return;

  const psid = ev.sender.id;
  if (m.mid && !(await kvSet(`m:${m.mid}`, "1", 3600, true))) return; // đã xử lý (Facebook gửi lại)
  if (await kvGet(`p:${psid}`)) return; // đang tạm dừng cho nhân viên

  if (HANDOFF_RE.test(norm(m.text))) {
    await kvSet(`p:${psid}`, "1", PAUSE_HANDOFF);
    await send(psid, "Mình đã chuyển tin nhắn cho nhân viên, bạn vui lòng chờ trong giây lát nhé.");
    return;
  }

  await typing(psid).catch(() => {});
  const hist = JSON.parse((await kvGet(`h:${psid}`)) || "[]");
  const lastUser = [...hist].reverse().find((x) => x.role === "user")?.text || "";
  const data = retrieve(await getRows(), `${lastUser} ${m.text}`);
  const reply = await askAI(hist, m.text, data);
  await send(psid, reply);

  hist.push({ role: "user", text: m.text }, { role: "bot", text: reply });
  await kvSet(`h:${psid}`, JSON.stringify(hist.slice(-8)), 24 * 3600);
}

module.exports = async (req, res) => {
  if (req.method === "GET") {
    const q = req.query;
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === VERIFY_TOKEN) return res.status(200).send(q["hub.challenge"]);
    return res.status(403).end();
  }
  if (req.method !== "POST") return res.status(405).end();

  const body = req.body;
  if (body?.object === "page") {
    for (const entry of body.entry || []) {
      for (const ev of entry.messaging || []) {
        try {
          await handleEvent(ev);
        } catch (e) {
          console.error(e);
          if (ev.sender?.id && ev.message && !ev.message.is_echo)
            await send(ev.sender.id, "Xin lỗi, hệ thống đang bận. Bạn vui lòng thử lại sau ít phút.").catch(() => {});
        }
      }
    }
  }
  res.status(200).send("EVENT_RECEIVED");
};

module.exports.__test = { parseCSV, retrieve, norm };
