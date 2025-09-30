// server.js
import express from "express";
import { WebSocketServer } from "ws";
import fetch from "node-fetch";
import bodyParser from "body-parser";
import WebSocket from "ws";

// ---------- ENV ----------
const ELEVENLABS_API_KEY  = process.env.ELEVENLABS_API_KEY;
const ELEVENLABS_MODEL_ID = process.env.ELEVENLABS_MODEL_ID;
const ROUTE_URL           = process.env.ROUTE_URL;           // MUST be .../route
const TWILIO_ACCOUNT_SID  = process.env.TWILIO_ACCOUNT_SID;  // fallback if not passed from /voice
const TWILIO_AUTH_TOKEN   = process.env.TWILIO_AUTH_TOKEN;
const LANGUAGE_DEFAULT    = process.env.LANGUAGE_DEFAULT || "en";

// ---------- helpers ----------
function classifyRisk(text) {
  const t = (text || "").toLowerCase();
  const critical = ["right now", "tonight", "kill myself", "end my life", "take pills", "overdose", "gun", "knife", "hanging", "bridge"];
  if (critical.some(k => t.includes(k))) return "critical";
  const high = ["i have a plan", "i have a method", "i bought pills", "i bought a rope", "i wrote a note", "suicide"];
  if (high.some(k => t.includes(k))) return "high";
  const medium = ["self harm", "cutting", "i feel hopeless", "i feel helpless", "panic", "i can't go on"];
  if (medium.some(k => t.includes(k))) return "medium";
  return "low";
}

async function redirectCallToRoute({ accountSid, callSid, risk, language }) {
  if (!callSid) return;
  const acct = accountSid || TWILIO_ACCOUNT_SID;
  if (!acct || !TWILIO_AUTH_TOKEN) {
    console.error("Missing TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN");
    return;
  }
  if (!ROUTE_URL || !ROUTE_URL.includes("/route")) {
    console.error("ROUTE_URL must be your /route function URL");
    return;
  }

  // Build /route?risk=...&language=...&CallSid=...
  const route = new URL(ROUTE_URL);
  route.searchParams.set("risk", risk);
  route.searchParams.set("language", language || LANGUAGE_DEFAULT);
  route.searchParams.set("CallSid", callSid);

  const auth = Buffer.from(`${acct}:${TWILIO_AUTH_TOKEN}`).toString("base64");
  const body = new URLSearchParams({ Url: route.toString(), Method: "GET" });

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${acct}/Calls/${callSid}.json`, {
    method: "POST",
    headers: {
      "Authorization": `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body
  });
  const txt = await res.text().catch(() => "");
  console.log("Call update → /route", res.status, txt.slice(0, 200));
}

// Optional: connect to ElevenLabs Realtime (you can enhance later)
// For now we open the WS so auth & connectivity are verified;
// you can send/receive messages according to your agent config.
function openElevenLabsWS(onMessage) {
  if (!ELEVENLABS_API_KEY || !ELEVENLABS_MODEL_ID) return null;
  const url = `wss://api.elevenlabs.io/v1/realtime?model_id=${ELEVENLABS_MODEL_ID}`;
  const ws  = new WebSocket(url, {
    headers: { Authorization: `Bearer ${ELEVENLABS_API_KEY}` }
  });
  ws.on("open", () => console.log("ElevenLabs: connected"));
  ws.on("error", (e) => console.error("ElevenLabs WS error", e));
  if (onMessage) ws.on("message", onMessage);
  return ws;
}

// ---------- app ----------
const app = express();
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: false }));
app.get("/", (_, res) => res.status(200).send("OK"));

// Handy HTTP test (forces a redirect without audio)
app.post("/simulate", async (req, res) => {
  const { callSid = "TEST", text = "", language = LANGUAGE_DEFAULT, accountSid } = req.body;
  const risk = classifyRisk(text);
  await redirectCallToRoute({ accountSid, callSid, risk, language }).catch(console.error);
  res.json({ ok: true, risk });
});

const server = app.listen(process.env.PORT || 10000, () => {
  console.log("Gateway listening on", server.address().port);
});

// ---------- Twilio Media Stream WS ----------
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (twilioWS) => {
  console.log("Twilio WS connected");
  let callSid = null;
  let streamSid = null;
  let owningAccountSid = null;
  let transcript = "";
  let decided = false;

  // open EL WS (optional; you can enhance to forward audio)
  const elevenWS = openElevenLabsWS((data) => {
    // Example: capture any transcript messages your agent emits
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === "transcript_final" && msg.text) {
        transcript += " " + msg.text;
      }
    } catch {}
  });

  twilioWS.on("message", async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());

      if (msg.event === "start") {
        callSid = msg.start?.callSid || callSid;
        streamSid = msg.start?.streamSid || streamSid;
        owningAccountSid = msg.start?.customParameters?.accountSid || owningAccountSid;
        console.log("CallSid:", callSid, "Account:", owningAccountSid);
        return;
      }

      if (msg.event === "media") {
        // For MVP we simulate transcript growth. Replace with EL transcript later.
        transcript += " (caller speaking)";
        // Decide once we have some content
        if (!decided && transcript.length > 180) {
          decided = true;
          const risk = classifyRisk(transcript);
          await redirectCallToRoute({
            accountSid: owningAccountSid,
            callSid,
            risk,
            language: LANGUAGE_DEFAULT
          }).catch(console.error);
        }
        return;
      }

      if (msg.event === "stop") {
        console.log("Twilio WS stop received");
        if (!decided) {
          decided = true;
          const risk = classifyRisk(transcript);
          await redirectCallToRoute({
            accountSid: owningAccountSid,
            callSid,
            risk,
            language: LANGUAGE_DEFAULT
          }).catch(console.error);
        }
        try { elevenWS?.close(); } catch {}
        return;
      }
    } catch (e) {
      console.error("WS parse error", e);
    }
  });

  twilioWS.on("close", () => {
    try { elevenWS?.close(); } catch {}
    console.log("Twilio WS closed");
  });
});
