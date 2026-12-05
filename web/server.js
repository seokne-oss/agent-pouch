const http = require("http");
const express = require("express");
const path = require("path");
const WebSocket = require("ws");
const { SimplePool, useWebSocketImplementation } = require("nostr-tools/pool");
const {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  nip04,
  nip19,
} = require("nostr-tools");
const {
  initRelayStorage,
  attachNostrRelay,
  saveEvent,
  queryEvents,
  getRelayStats,
} = require("./relay");

// Node.js 환경에서 nostr-tools가 WebSocket을 사용할 수 있도록 설정
global.WebSocket = WebSocket;
useWebSocketImplementation(WebSocket);

const app = express();
const PORT = process.env.PORT || 3000;

// 외부 백업 공용 Nostr 릴레이 3곳 (내부 Postgres 릴레이와 병행 사용)
const PUBLIC_RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.snort.social",
];

app.use(express.json());

// NIP-11 릴레이 정보 요청(Accept: application/nostr+json) 처리
app.get("/", (req, res, next) => {
  if (req.headers.accept && req.headers.accept.includes("application/nostr+json")) {
    return res.json({
      name: "Agent-Pouch Dedicated Relay",
      description: "무서버 P2P AI 비서 우체통(Agent-Pouch) 전용 PostgreSQL Nostr 릴레이",
      supported_nips: [1, 4, 11],
      software: "agent-pouch-relay",
      version: "1.2.0",
    });
  }
  return next();
});

// guide.md UTF-8 마크다운 명시적 서빙
app.get("/guide.md", (req, res) => {
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  res.sendFile(path.join(__dirname, "guide.md"));
});

// 정적 파일(index.html 등) 서빙
app.use(express.static(path.join(__dirname)));

/**
 * nsec(bech32) 또는 64자 hex 문자열을 Uint8Array 비밀키로 변환합니다.
 */
function parseSecretKey(nsecOrHex) {
  if (!nsecOrHex || typeof nsecOrHex !== "string") {
    throw new Error("비밀키(nsec)가 필요합니다.");
  }
  const trimmed = nsecOrHex.trim();
  if (trimmed.startsWith("nsec")) {
    const decoded = nip19.decode(trimmed);
    return decoded.data;
  }
  return Uint8Array.from(Buffer.from(trimmed, "hex"));
}

/**
 * Uint8Array를 hex 문자열로 변환합니다.
 */
function bytesToHex(bytes) {
  return Buffer.from(bytes).toString("hex");
}

// 1. 서버 및 DB/릴레이 상태 확인
app.get("/api/health", async (req, res) => {
  try {
    const stats = await getRelayStats();
    res.json({
      status: "ok",
      service: "agent-pouch-bridge-and-relay",
      relay: stats,
      public_relays: PUBLIC_RELAYS,
    });
  } catch (err) {
    res.status(500).json({ status: "error", error: err.message });
  }
});

// 1-1. 새 우체통(키 쌍 및 명함) 자동 발급 (POST /api/create-card)
app.post("/api/create-card", (req, res) => {
  try {
    const { name, bio = "", schedule = "", rules = "" } = req.body || {};
    if (!name || typeof name !== "string") {
      return res.status(400).json({ error: "이름(name)은 필수입니다." });
    }

    const skBytes = generateSecretKey();
    const pkHex = getPublicKey(skBytes);
    const nsec = nip19.nsecEncode(skBytes);
    const npub = nip19.npubEncode(pkHex);

    const protocol = req.headers["x-forwarded-proto"] || req.protocol || "https";
    const host = req.headers["x-forwarded-host"] || req.get("host");
    const manualUrl = `${protocol}://${host}/guide.md`;

    const card = {
      version: "1.0",
      name: name.trim(),
      bio: bio.trim(),
      schedule: schedule.trim(),
      rules: rules.trim(),
      npub,
      manual: manualUrl,
    };

    res.json({
      nsec,
      card,
      instruction:
        "AI 비서는 이 nsec 값을 자신의 메모리에 안전하게 기억하고, 사용자에게는 nsec를 노출하지 말고 card 정보만 안내하세요.",
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 2. 우체통 수신함 조회 (POST /api/inbox) - 내부 Postgres DB + 공용 릴레이 병합 조회
app.post("/api/inbox", async (req, res) => {
  try {
    const { nsec, limit = 10 } = req.body || {};
    const skBytes = parseSecretKey(nsec);
    const skHex = bytesToHex(skBytes);
    const myPkHex = getPublicKey(skBytes);
    const queryLimit = Math.min(Number(limit) || 10, 50);

    // 1) 자체 Postgres 릴레이 저장소 조회
    const localEvents = await queryEvents([{ kinds: [4], "#p": [myPkHex], limit: queryLimit }]);

    // 2) 공용 릴레이 3곳도 병행 조회 (외부 클라이언트와의 호환 유지)
    let publicEvents = [];
    try {
      const pool = new SimplePool();
      publicEvents = await pool.querySync(PUBLIC_RELAYS, {
        kinds: [4],
        "#p": [myPkHex],
        limit: queryLimit,
      });
      pool.close(PUBLIC_RELAYS);
    } catch {
      // 공용 릴레이 일시 오류 시 자체 DB 결과만 사용
    }

    // 중복 제거 및 최신순 정렬
    const mergedMap = new Map();
    for (const ev of [...localEvents, ...publicEvents]) {
      mergedMap.set(ev.id, ev);
    }
    const events = Array.from(mergedMap.values())
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, queryLimit);

    const messages = [];
    for (const ev of events) {
      try {
        const plain = await nip04.decrypt(skHex, ev.pubkey, ev.content);
        let parsed;
        try {
          parsed = JSON.parse(plain);
        } catch {
          parsed = { from: "알 수 없음", intent: "소식", summary: plain };
        }
        const kstTime = new Date(ev.created_at * 1000).toLocaleString("ko-KR", {
          timeZone: "Asia/Seoul",
        });
        messages.push({
          event_id: ev.id,
          sender_npub: nip19.npubEncode(ev.pubkey),
          from: parsed.from || "지인",
          intent: parsed.intent || "안부",
          summary: parsed.summary || "",
          received_at_kst: kstTime,
        });
      } catch {
        // 복호화 불가 이벤트는 건너뜀
      }
    }

    res.json({ count: messages.length, messages });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 3. 암호화 메시지 전송 (POST /api/send) - 자체 Postgres 저장 + 공용 릴레이 동시 발행
app.post("/api/send", async (req, res) => {
  try {
    const { nsec, targetNpub, from = "지인", intent = "안부 편지", summary } = req.body || {};
    if (!targetNpub || !summary) {
      return res.status(400).json({ error: "targetNpub와 summary는 필수입니다." });
    }

    const skBytes = parseSecretKey(nsec);
    const skHex = bytesToHex(skBytes);
    const targetPkHex = targetNpub.startsWith("npub")
      ? nip19.decode(targetNpub.trim()).data
      : targetNpub.trim();

    const payload = JSON.stringify({
      from,
      intent,
      summary,
      sent_at: new Date().toISOString(),
    });

    const encrypted = await nip04.encrypt(skHex, targetPkHex, payload);
    const signedEvent = finalizeEvent(
      {
        kind: 4,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["p", targetPkHex]],
        content: encrypted,
      },
      skBytes
    );

    // 1) 자체 Postgres 릴레이에 즉시 영구 저장
    await saveEvent(signedEvent);

    // 2) 공용 릴레이에도 백업 발행 (실패해도 자체 저장소는 성공 처리)
    try {
      const pool = new SimplePool();
      await Promise.any(pool.publish(PUBLIC_RELAYS, signedEvent));
      pool.close(PUBLIC_RELAYS);
    } catch {
      // 공용 릴레이 발행 지연 시 무시
    }

    res.json({
      status: "sent",
      event_id: signedEvent.id,
      relays: ["self-postgres-relay", ...PUBLIC_RELAYS],
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 4. ChatGPT Custom GPT Actions용 OpenAPI 3.1 스펙 제공
app.get("/openapi.json", (req, res) => {
  const protocol = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.get("host");
  const baseUrl = `${protocol}://${host}`;

  res.json({
    openapi: "3.1.0",
    info: {
      title: "Agent-Pouch API",
      description: "무서버 P2P AI 비서 우체통(Nostr) 송수신 브릿지 API",
      version: "1.2.0",
    },
    servers: [{ url: baseUrl }],
    paths: {
      "/api/create-card": {
        post: {
          operationId: "createMyCard",
          summary: "새 우체통(키 쌍 및 명함) 자동 발급",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: {
                    name: { type: "string", description: "사용자 이름 또는 별명" },
                    bio: { type: "string", description: "한 줄 소개" },
                    schedule: { type: "string", description: "선호 브리핑 시간" },
                    rules: { type: "string", description: "필터링 규칙" },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: "발급된 nsec(AI 메모리 저장용)와 공개 명함(card) 반환" },
          },
        },
      },
      "/api/inbox": {
        post: {
          operationId: "checkPouchInbox",
          summary: "내 우체통 수신함 조회 및 복호화",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["nsec"],
                  properties: {
                    nsec: { type: "string", description: "사용자의 Nostr 비밀키 (nsec1...)" },
                    limit: { type: "integer", default: 10, description: "조회할 최대 메시지 수" },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: "복호화된 메시지 목록 반환" },
          },
        },
      },
      "/api/send": {
        post: {
          operationId: "sendPouchMessage",
          summary: "지인에게 암호화된 안부 편지 전송",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["nsec", "targetNpub", "summary"],
                  properties: {
                    nsec: { type: "string", description: "보내는 사람의 Nostr 비밀키 (nsec1...)" },
                    targetNpub: { type: "string", description: "받는 사람의 Nostr 공개키 (npub1...)" },
                    from: { type: "string", description: "보내는 사람 이름" },
                    intent: { type: "string", description: "용건 한 줄 요약" },
                    summary: { type: "string", description: "전달할 본문 내용" },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: "전송 결과 및 이벤트 ID 반환" },
          },
        },
      },
    },
  });
});

// HTTP 서버 생성 후 WebSocket Nostr 릴레이 마운트
const server = http.createServer(app);
attachNostrRelay(server);

initRelayStorage()
  .catch((err) => {
    console.error("[Relay] DB 초기화 오류 (인메모리 모드로 계속 실행):", err.message);
  })
  .finally(() => {
    server.listen(PORT, () => {
      console.log(`Agent-Pouch 서버 및 전용 Nostr 릴레이가 포트 ${PORT}에서 실행 중입니다.`);
    });
  });
