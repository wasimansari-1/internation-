import React, { useState } from 'react';
import {
  ShieldCheck,
  Key,
  Terminal,
  Copy,
  Check,
  Code2,
  Lock,
  Zap,
  Globe,
  AlertTriangle,
  CheckCircle2,
} from 'lucide-react';

export default function PartnerApiDocs() {
  const [activeLang, setActiveLang] = useState('nodejs');
  const [copiedIndex, setCopiedIndex] = useState(null);

  const originUrl =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://your-api-domain.com';

  const copyToClipboard = (text, idx) => {
    navigator.clipboard.writeText(text);
    setCopiedIndex(idx);
    setTimeout(() => setCopiedIndex(null), 2000);
  };

  const CODE_SNIPPETS = {
    nodejs: `// =========================================================================
// Universal Sports & Casino Partner Backend Client (Node.js / Axios)
// IMPORTANT: Run ONLY from your whitelisted Backend Server (never frontend JS)
// =========================================================================
import axios from "axios";
import crypto from "crypto";

const API_BASE_URL = "${originUrl}";
const API_KEY = "uapi_live_your_api_key_here";      // Given by Admin upon IP Whitelist
const API_SECRET = "sec_live_your_secret_here";      // Unique per-IP AES-256 Secret

const apiClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: 8000,
  headers: {
    "X-API-Key": API_KEY,
    "X-Payload-Encryption": "aes-256", // Requests sealed AES-256-CBC payload
    "Content-Type": "application/json"
  }
});

/**
 * Diamond-Grade AES-256 Payload Decryption
 * Automatically handles both encrypted ({ enc: true, salt, data }) & plain JSON
 */
function decryptDiamondPayload(payload, secretKey = API_SECRET) {
  if (!payload || typeof payload !== "object" || !payload.enc || !payload.data || !payload.salt) {
    return payload;
  }
  const key = crypto.createHash("sha256").update(secretKey).digest();
  const iv = Buffer.from(payload.salt, "hex");
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  let decrypted = decipher.update(payload.data, "base64", "utf8");
  decrypted += decipher.final("utf8");
  return JSON.parse(decrypted);
}

// 1. Fetch Active Sports Events (Cricket = 4, Soccer = 1, Tennis = 2)
async function getSportsEvents(sportId = "4") {
  const res = await apiClient.get(\`/api/sports/\${sportId}/events\`);
  return decryptDiamondPayload(res.data);
}

// 2. Fetch Real-Time Match Odds, Bookmaker Bhav & Fancy Rates
async function getLiveCricketRates(eventId, sportId = "4") {
  const res = await apiClient.get(\`/api/sports/live-rates/\${eventId}?sportId=\${sportId}\`);
  return decryptDiamondPayload(res.data);
}

// 3. Fetch Live Casino Table Odds & Countdown (e.g. 99.0010 Teen Patti, 88.0021 Head & Tails)
async function getCasinoLiveOdds(gameId = "99.0010") {
  const res = await apiClient.get(\`/api/casino/live-odds/\${gameId}\`);
  return decryptDiamondPayload(res.data);
}

// 4. Fetch Live Casino Results History
async function getCasinoResults(gameId = "99.0010") {
  const res = await apiClient.get(\`/api/casino/results/\${gameId}\`);
  return decryptDiamondPayload(res.data);
}

// 5. Fetch Zero-Latency Live Stream Link (Sports / Casino)
async function getStreamLinks(eventId = "33924716", casinoGameId = "99.0010") {
  const [sportsStream, casinoStream] = await Promise.all([
    apiClient.post("/api/stream/watch-link", { streamId: eventId, sportId: "4" }).catch(() => null),
    apiClient.get(\`/api/casino/watch-link/\${casinoGameId}\`),
  ]);
  return {
    sports: sportsStream ? decryptDiamondPayload(sportsStream.data) : null,
    casino: decryptDiamondPayload(casinoStream.data),
  };
}`,

    php: `<?php
// =========================================================================
// Universal Sports & Casino Partner Backend Client (PHP 7.4+ / cURL)
// IMPORTANT: Call from your whitelisted server only (never expose API_SECRET)
// =========================================================================

define('API_BASE_URL', '${originUrl}');
define('API_KEY', 'uapi_live_your_api_key_here');
define('API_SECRET', 'sec_live_your_secret_here');

function decryptDiamondPayload($payload, $secretKey = API_SECRET) {
    if (!is_array($payload) || empty($payload['enc']) || empty($payload['data']) || empty($payload['salt'])) {
        return $payload; // Plain JSON fallback
    }
    $key = hash('sha256', $secretKey, true);
    $iv = hex2bin($payload['salt']);
    $decrypted = openssl_decrypt($payload['data'], 'AES-256-CBC', $key, 0, $iv);
    return json_decode($decrypted, true);
}

function callUniversalApi($endpoint, $method = 'GET', $body = null) {
    $ch = curl_init(API_BASE_URL . $endpoint);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_TIMEOUT, 8);
    curl_setopt($ch, CURLOPT_HTTPHEADER, [
        'X-API-Key: ' . API_KEY,
        'X-Payload-Encryption: aes-256',
        'Content-Type: application/json'
    ]);

    if ($method === 'POST') {
        curl_setopt($ch, CURLOPT_POST, true);
        if ($body !== null) curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body));
    }

    $rawResponse = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    $json = json_decode($rawResponse, true);
    if ($httpCode >= 400) {
        return ['error' => true, 'status' => $httpCode, 'response' => $json];
    }
    return decryptDiamondPayload($json);
}

// Example 1: Fetch Sports Events (Cricket = 4)
$events = callUniversalApi('/api/sports/4/events');

// Example 2: Fetch Live Cricket Match Odds & Fancy
$rates = callUniversalApi('/api/sports/live-rates/33924716?sportId=4');

// Example 3: Fetch Live 20-20 Teen Patti Odds
$casinoOdds = callUniversalApi('/api/casino/live-odds/99.0010');
print_r($casinoOdds);
?>`,

    python: `# =========================================================================
# Universal Sports & Casino Partner Backend Client (Python 3.8+)
# pip install requests pycryptodome
# =========================================================================
import requests
import json
import hashlib
from Crypto.Cipher import AES
from base64 import b64decode

API_BASE_URL = "${originUrl}"
API_KEY = "uapi_live_your_api_key_here"
API_SECRET = "sec_live_your_secret_here"

HEADERS = {
    "X-API-Key": API_KEY,
    "X-Payload-Encryption": "aes-256",
    "Content-Type": "application/json",
}

def decrypt_diamond_payload(payload, secret_key=API_SECRET):
    if not isinstance(payload, dict) or not payload.get("enc") or not payload.get("data"):
        return payload
    key = hashlib.sha256(secret_key.encode("utf-8")).digest()
    iv = bytes.fromhex(payload["salt"])
    cipher = AES.new(key, AES.MODE_CBC, iv)
    decrypted_bytes = cipher.decrypt(b64decode(payload["data"]))
    pad_len = decrypted_bytes[-1]
    return json.loads(decrypted_bytes[:-pad_len].decode("utf-8"))

# 1. Fetch Live Sports Events & Rates
events_res = requests.get(f"{API_BASE_URL}/api/sports/4/events", headers=HEADERS, timeout=8)
print("Events:", decrypt_diamond_payload(events_res.json()))

rates_res = requests.get(f"{API_BASE_URL}/api/sports/live-rates/33924716?sportId=4", headers=HEADERS, timeout=8)
print("Rates:", decrypt_diamond_payload(rates_res.json()))

# 2. Fetch Live Casino Odds
casino_res = requests.get(f"{API_BASE_URL}/api/casino/live-odds/99.0010", headers=HEADERS, timeout=8)
print("Casino:", decrypt_diamond_payload(casino_res.json()))`,

    embeds: `<!-- ========================================================================= -->
<!-- Frontend Website Iframe Embeds (Whitelist your Domain in /master first!)    -->
<!-- NOTE: Only Scoreboards, Results & Stream Players work on Frontend Browsers -->
<!-- Raw Odds/Rates APIs MUST always be fetched via your Whitelisted Backend IP -->
<!-- ========================================================================= -->

<!-- 1. Live Cricket / Soccer / Tennis Scoreboard Widget -->
<iframe
  src="${originUrl}/api/sports/scoreboard-frame/33924716?sportId=4"
  width="100%"
  height="220"
  frameborder="0"
  allowfullscreen
></iframe>

<!-- 2. Live Sports Match TV Player (HLS Ultra-Low Latency) -->
<iframe
  src="${originUrl}/api/stream/sports-tv-proxy/33924716?sportId=4"
  width="100%"
  height="420"
  frameborder="0"
  allow="autoplay; fullscreen"
  allowfullscreen
></iframe>

<!-- 3. Direct Studio Casino Dealer Stream Player (e.g. 3030 = Teen Patti 20-20) -->
<iframe
  src="${originUrl}/api/direct-stream/casino/player/3030"
  width="100%"
  height="420"
  frameborder="0"
  allow="autoplay; fullscreen"
  allowfullscreen
></iframe>

<!-- 4. Live Match Radar Tracker -->
<iframe
  src="${originUrl}/api/direct-stream/sports/radar/33924716"
  width="100%"
  height="320"
  frameborder="0"
></iframe>`,

    curl: `# Check your outbound IP status (Before whitelist -> returns 403 with your clientIp)
curl -i "${originUrl}/api/sports/list" \\
  -H "X-API-Key: uapi_live_your_api_key_here" \\
  -H "X-Payload-Encryption: aes-256"

# Once Admin whitelists your IP in /master, this immediately returns 200 OK (AES-256 encrypted)
# Test Casino Live Odds:
curl -s "${originUrl}/api/casino/live-odds/99.0010" \\
  -H "X-API-Key: uapi_live_your_api_key_here" \\
  -H "X-Payload-Encryption: aes-256"`,
  };

  const ENDPOINTS = [
    {
      category: 'Sports & Exchange',
      method: 'GET',
      path: '/api/sports/list',
      access: 'IP Whitelist / API Key',
      desc: 'Active sports catalog (Cricket = 4, Soccer = 1, Tennis = 2, Horse Racing = 7, etc.)',
    },
    {
      category: 'Sports & Exchange',
      method: 'GET',
      path: '/api/sports/:sportId/events',
      access: 'IP Whitelist / API Key',
      desc: 'All live & upcoming matches for a sportId (or use /api/sports/events for all sports)',
    },
    {
      category: 'Sports & Exchange',
      method: 'GET',
      path: '/api/sports/live-rates/:eventId?sportId=4',
      access: 'IP Whitelist / API Key',
      desc: 'Real-time Match Odds, Bookmaker Bhav, Fancy sessions & Sportsbook (Redis Pub/Sub sub-ms cache)',
    },
    {
      category: 'Sports & Exchange',
      method: 'POST',
      path: '/api/sports/markets-event-list',
      access: 'IP Whitelist / API Key',
      desc: 'Complete market layout, runners, limits, fancy list & news for { eventId, sportId }',
    },
    {
      category: 'Sports & Scoreboard',
      method: 'GET',
      path: '/api/sports/score/:eventId?sportId=4',
      access: 'IP or Whitelisted Domain',
      desc: 'Live JSON scorecard, commentary & last 6 balls data',
    },
    {
      category: 'Sports & Scoreboard',
      method: 'GET',
      path: '/api/sports/scoreboard-frame/:eventId?sportId=4',
      access: 'IP or Whitelisted Domain',
      desc: 'Ready-to-embed responsive HTML scoreboard iframe widget',
    },
    {
      category: 'Sports & Exchange',
      method: 'GET',
      path: '/api/sports/news',
      access: 'IP Whitelist / API Key',
      desc: 'Global sports exchange news ticker (or /api/sports/news/:eventId for match-level news)',
    },
    {
      category: 'Live Casino',
      method: 'GET / POST',
      path: '/api/casino/tables',
      access: 'IP Whitelist / API Key',
      desc: 'All active live dealer studio tables (Teen Patti, Lucky 7, Dragon Tiger, Baccarat, etc.)',
    },
    {
      category: 'Live Casino',
      method: 'GET',
      path: '/api/casino/live-odds/:gameId',
      access: 'IP Whitelist / API Key',
      desc: 'Live odds, roundId, timer countdown, cardsArr, status & winner badges (<1ms WebSocket RAM)',
    },
    {
      category: 'Live Casino',
      method: 'GET',
      path: '/api/casino/results/:gameId',
      access: 'IP or Whitelisted Domain',
      desc: 'Last 10+ declared round results history with winner badges',
    },
    {
      category: 'Live Casino',
      method: 'GET',
      path: '/api/casino/result/:gameId',
      access: 'IP or Whitelisted Domain',
      desc: 'Instant single latest declared round winner & card snapshot',
    },
    {
      category: 'Live Video Streams',
      method: 'GET',
      path: '/api/casino/watch-link/:gameId',
      access: 'IP Whitelist / API Key',
      desc: 'Returns direct casino dealer stream link or proxy fallback URL',
    },
    {
      category: 'Live Video Streams',
      method: 'GET',
      path: '/api/casino/stream-proxy/:gameId',
      access: 'IP or Whitelisted Domain',
      desc: 'Embeddable live dealer casino video player iframe',
    },
    {
      category: 'Live Video Streams',
      method: 'POST',
      path: '/api/stream/watch-link',
      access: 'IP Whitelist / API Key',
      desc: 'Body: { streamId, sportId } — acquires live sports TV stream feed URL',
    },
    {
      category: 'Live Video Streams',
      method: 'GET',
      path: '/api/stream/sports-tv-proxy/:eventId?sportId=4',
      access: 'IP or Whitelisted Domain',
      desc: 'Embeddable ultra-low latency HLS Sports TV iframe player',
    },
    {
      category: 'Direct Stream Engine',
      method: 'GET',
      path: '/api/direct-stream/casino/player/:gameId',
      access: 'IP or Whitelisted Domain',
      desc: 'Direct studio H5Live / Nanocosmos casino player (use /casino/link/:gameId for JSON link)',
    },
    {
      category: 'Direct Stream Engine',
      method: 'GET',
      path: '/api/direct-stream/sports/player/:eventId',
      access: 'IP or Whitelisted Domain',
      desc: 'Direct sports WebRTC/HLS player (and /api/direct-stream/sports/radar/:eventId for radar)',
    },
  ];

  const ERROR_CODES = [
    {
      code: '403 ERR_IP_NOT_WHITELISTED',
      cause: 'Client server IP (or frontend domain for embeds) is not yet whitelisted in /master.',
      fix: 'Copy the returned "clientIp" from the 403 JSON and send it to Admin to whitelist.',
    },
    {
      code: '403 ERR_INVALID_API_KEY',
      cause: 'X-API-Key header does not match the active key assigned to your whitelisted IP.',
      fix: 'Verify X-API-Key matches the exact uapi_live_... key issued for that server IP.',
    },
    {
      code: '403 ERR_SCOPE_RESTRICTED',
      cause: 'Your plan scope (e.g., CASINO or SPORTS) does not include the requested route group.',
      fix: 'Ask Admin to upgrade your IP whitelist scope to ALL or the required module.',
    },
    {
      code: '429 ERR_RATE_LIMIT_EXCEEDED',
      cause: 'Un-whitelisted public IP or repeated failed login attempts exceeded quota.',
      fix: 'Whitelist your production IP for unlimited zero-throttle partner access.',
    },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
      {/* Overview Hero Banner */}
      <div
        style={{
          background: 'linear-gradient(135deg, #064e3b 0%, #022c22 100%)',
          borderRadius: '14px',
          border: '1px solid #059669',
          padding: '28px 32px',
          color: '#ffffff',
          boxShadow: '0 8px 30px rgba(5, 150, 105, 0.15)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '8px', flexWrap: 'wrap' }}>
          <div
            style={{
              width: '36px',
              height: '36px',
              borderRadius: '8px',
              background: '#10b981',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#064e3b',
            }}
          >
            <ShieldCheck size={22} />
          </div>
          <h2 style={{ fontSize: '20px', fontWeight: 800, margin: 0, letterSpacing: '-0.3px' }}>
            Enterprise Partner API &amp; Onboarding Guide
          </h2>
          <span
            style={{
              background: 'rgba(52, 211, 153, 0.2)',
              color: '#6ee7b7',
              fontSize: '11px',
              fontWeight: 800,
              padding: '3px 10px',
              borderRadius: '999px',
              border: '1px solid rgba(52, 211, 153, 0.4)',
            }}
          >
            8-WORKER CLUSTER + REDIS PUB/SUB
          </span>
        </div>
        <p style={{ color: '#d1fae5', fontSize: '13px', lineHeight: 1.6, margin: 0, maxWidth: '860px' }}>
          Partners integrate our SDK on their <strong>backend server first</strong>. Until Admin whitelists the partner&apos;s server IP, every raw API returns <code>403 ERR_IP_NOT_WHITELISTED</code>. Once whitelisted in <strong>/master</strong>, all 8 cluster workers sync within 1 second and live AES-256 encrypted JSON flows automatically with zero code changes.
        </p>
      </div>

      {/* 4-Step Buyer Onboarding & Whitelist Activation Flow */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '14px' }}>
        <div style={{ background: '#0d1520', border: '1px solid #1e293b', borderRadius: '12px', padding: '18px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
            <div style={{ width: '26px', height: '26px', borderRadius: '50%', background: '#065f46', color: '#34d399', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: '12px' }}>
              1
            </div>
            <h3 style={{ fontSize: '13.5px', fontWeight: 700, color: '#f8fafc', margin: 0 }}>
              Integrate SDK on Your Server
            </h3>
          </div>
          <p style={{ fontSize: '12px', color: '#94a3b8', lineHeight: 1.5, margin: 0 }}>
            Put the Node/PHP/Python SDK below in your <strong>backend server</strong> (never expose <code>API_KEY</code> or <code>API_SECRET</code> in browser JS). Include <code>decryptDiamondPayload()</code>.
          </p>
        </div>

        <div style={{ background: '#0d1520', border: '1px solid #1e293b', borderRadius: '12px', padding: '18px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
            <div style={{ width: '26px', height: '26px', borderRadius: '50%', background: '#065f46', color: '#34d399', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: '12px' }}>
              2
            </div>
            <h3 style={{ fontSize: '13.5px', fontWeight: 700, color: '#f8fafc', margin: 0 }}>
              Send Outbound IP &amp; Domain
            </h3>
          </div>
          <p style={{ fontSize: '12px', color: '#94a3b8', lineHeight: 1.5, margin: 0 }}>
            Run 1 test curl from your server — it returns <code>403</code> with your exact <code>clientIp</code>. Send that <strong>Server IP</strong> + your <strong>Website Domain</strong> (for iframe players/scoreboards) to Admin.
          </p>
        </div>

        <div style={{ background: '#0d1520', border: '1px solid #1e293b', borderRadius: '12px', padding: '18px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
            <div style={{ width: '26px', height: '26px', borderRadius: '50%', background: '#065f46', color: '#34d399', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: '12px' }}>
              3
            </div>
            <h3 style={{ fontSize: '13.5px', fontWeight: 700, color: '#f8fafc', margin: 0 }}>
              Admin Whitelists in /master
            </h3>
          </div>
          <p style={{ fontSize: '12px', color: '#94a3b8', lineHeight: 1.5, margin: 0 }}>
            Admin adds your IP in <strong>Firewall &amp; IP Whitelist</strong> (which generates your unique <code>uapi_live_...</code> &amp; <code>sec_live_...</code>) and adds your domain in <strong>Results &amp; Scoreboard Whitelist</strong>.
          </p>
        </div>

        <div style={{ background: '#0d1520', border: '1px solid #059669', borderRadius: '12px', padding: '18px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
            <div style={{ width: '26px', height: '26px', borderRadius: '50%', background: '#059669', color: '#ffffff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: '12px' }}>
              <CheckCircle2 size={14} />
            </div>
            <h3 style={{ fontSize: '13.5px', fontWeight: 700, color: '#6ee7b7', margin: 0 }}>
              Instant Live Data Flow
            </h3>
          </div>
          <p style={{ fontSize: '12px', color: '#cbd5e1', lineHeight: 1.5, margin: 0 }}>
            Set your <code>API_KEY</code> + <code>API_SECRET</code> env vars. All 8 cluster workers activate instantly without restart — your server receives encrypted responses and decrypts them cleanly.
          </p>
        </div>
      </div>

      {/* Security Rules Notice */}
      <div
        style={{
          background: '#172030',
          border: '1px solid #334155',
          borderRadius: '10px',
          padding: '14px 18px',
          display: 'flex',
          alignItems: 'flex-start',
          gap: '12px',
          color: '#e2e8f0',
          fontSize: '12.5px',
          lineHeight: 1.55,
        }}
      >
        <Lock size={18} style={{ color: '#34d399', flexShrink: 0, marginTop: '2px' }} />
        <div>
          <strong>Strict Anti-Theft Architecture:</strong> Spoofed <code>X-Forwarded-For</code>, <code>CF-Connecting-IP</code>, or fake <code>Origin</code> headers are blocked automatically with <code>403</code>. Your <code>X-API-Key</code> is strictly locked to your whitelisted IP address and will fail with <code>403</code> if copied to any unauthorized server. When <code>X-Payload-Encryption: aes-256</code> or <code>X-API-Key</code> is sent (with encryption active), payloads are sealed with your private per-IP <code>API_SECRET</code>.
        </div>
      </div>

      {/* Code SDK Section */}
      <div
        style={{
          background: '#0b111a',
          borderRadius: '12px',
          border: '1px solid #1e293b',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: '14px 20px',
            background: '#070b12',
            borderBottom: '1px solid #1e293b',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Code2 size={16} style={{ color: '#10b981' }} />
            <span style={{ fontSize: '13px', fontWeight: 700, color: '#f8fafc' }}>
              Partner SDK, AES-256 Decryption &amp; Browser Embeds
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {[
              { id: 'nodejs', label: 'Node.js' },
              { id: 'php', label: 'PHP' },
              { id: 'python', label: 'Python' },
              { id: 'embeds', label: 'HTML Iframes' },
              { id: 'curl', label: 'cURL Test' },
            ].map((lang) => (
              <button
                key={lang.id}
                type="button"
                onClick={() => setActiveLang(lang.id)}
                style={{
                  background: activeLang === lang.id ? '#065f46' : '#1e293b',
                  color: activeLang === lang.id ? '#34d399' : '#94a3b8',
                  border: activeLang === lang.id ? '1px solid #059669' : '1px solid transparent',
                  borderRadius: '6px',
                  padding: '4px 12px',
                  fontSize: '11px',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                {lang.label}
              </button>
            ))}

            <button
              type="button"
              onClick={() => copyToClipboard(CODE_SNIPPETS[activeLang], 'sdk')}
              style={{
                background: '#1e293b',
                color: copiedIndex === 'sdk' ? '#34d399' : '#cbd5e1',
                border: '1px solid #334155',
                borderRadius: '6px',
                padding: '4px 10px',
                fontSize: '11px',
                fontWeight: 600,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              {copiedIndex === 'sdk' ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedIndex === 'sdk' ? 'Copied' : 'Copy Code'}</span>
            </button>
          </div>
        </div>

        <pre
          style={{
            margin: 0,
            padding: '18px 20px',
            background: '#070c14',
            color: '#e2e8f0',
            fontSize: '12px',
            fontFamily: "'JetBrains Mono', 'Fira Code', Menlo, Consolas, monospace",
            lineHeight: 1.6,
            overflowX: 'auto',
          }}
        >
          <code>{CODE_SNIPPETS[activeLang]}</code>
        </pre>
      </div>

      {/* Endpoint Catalogue Table */}
      <div
        style={{
          background: '#0b111a',
          borderRadius: '12px',
          border: '1px solid #1e293b',
          overflow: 'hidden',
        }}
      >
        <div style={{ padding: '16px 20px', background: '#070b12', borderBottom: '1px solid #1e293b' }}>
          <h3 style={{ fontSize: '14px', fontWeight: 800, color: '#f8fafc', margin: 0 }}>
            Verified Production Endpoints ({ENDPOINTS.length} Live Routes)
          </h3>
          <p style={{ fontSize: '12px', color: '#64748b', margin: '3px 0 0 0' }}>
            Raw odds/data endpoints require a whitelisted server IP; Scoreboards, Results &amp; Video Iframes also work on whitelisted frontend domains.
          </p>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '12px' }}>
            <thead>
              <tr style={{ background: '#080e18', borderBottom: '1px solid #1e293b', color: '#94a3b8' }}>
                <th style={{ padding: '12px 16px', fontWeight: 700 }}>Category</th>
                <th style={{ padding: '12px 16px', fontWeight: 700 }}>Method</th>
                <th style={{ padding: '12px 16px', fontWeight: 700 }}>Endpoint Path</th>
                <th style={{ padding: '12px 16px', fontWeight: 700 }}>Access Rule</th>
                <th style={{ padding: '12px 16px', fontWeight: 700 }}>Description</th>
              </tr>
            </thead>
            <tbody>
              {ENDPOINTS.map((ep, i) => (
                <tr key={i} style={{ borderBottom: '1px solid #141e2e' }}>
                  <td style={{ padding: '12px 16px', color: '#38bdf8', fontWeight: 600 }}>{ep.category}</td>
                  <td style={{ padding: '12px 16px' }}>
                    <span
                      style={{
                        padding: '2px 6px',
                        borderRadius: '4px',
                        fontWeight: 800,
                        fontSize: '10px',
                        background: ep.method.includes('POST') ? 'rgba(5, 150, 105, 0.2)' : 'rgba(2, 132, 199, 0.2)',
                        color: ep.method.includes('POST') ? '#34d399' : '#38bdf8',
                        border: ep.method.includes('POST') ? '1px solid #059669' : '1px solid #0284c7',
                      }}
                    >
                      {ep.method}
                    </span>
                  </td>
                  <td style={{ padding: '12px 16px', fontFamily: 'monospace', color: '#f8fafc', fontWeight: 700 }}>
                    {ep.path}
                  </td>
                  <td style={{ padding: '12px 16px', fontSize: '11px', color: ep.access.includes('Domain') ? '#fbbf24' : '#34d399', fontWeight: 600 }}>
                    {ep.access}
                  </td>
                  <td style={{ padding: '12px 16px', color: '#94a3b8' }}>{ep.desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Error Codes Reference */}
      <div
        style={{
          background: '#0b111a',
          borderRadius: '12px',
          border: '1px solid #1e293b',
          overflow: 'hidden',
        }}
      >
        <div style={{ padding: '14px 20px', background: '#070b12', borderBottom: '1px solid #1e293b', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <AlertTriangle size={15} style={{ color: '#fbbf24' }} />
          <h3 style={{ fontSize: '14px', fontWeight: 800, color: '#f8fafc', margin: 0 }}>
            Firewall Responses &amp; Troubleshooting
          </h3>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '12px' }}>
            <thead>
              <tr style={{ background: '#080e18', borderBottom: '1px solid #1e293b', color: '#94a3b8' }}>
                <th style={{ padding: '11px 16px', fontWeight: 700 }}>Status &amp; Code</th>
                <th style={{ padding: '11px 16px', fontWeight: 700 }}>Cause</th>
                <th style={{ padding: '11px 16px', fontWeight: 700 }}>Resolution</th>
              </tr>
            </thead>
            <tbody>
              {ERROR_CODES.map((er, i) => (
                <tr key={i} style={{ borderBottom: '1px solid #141e2e' }}>
                  <td style={{ padding: '11px 16px', fontFamily: 'monospace', color: '#f87171', fontWeight: 700 }}>{er.code}</td>
                  <td style={{ padding: '11px 16px', color: '#cbd5e1' }}>{er.cause}</td>
                  <td style={{ padding: '11px 16px', color: '#94a3b8' }}>{er.fix}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
