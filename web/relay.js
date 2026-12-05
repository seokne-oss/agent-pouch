/**
 * Agent-Pouch 전용 Nostr 릴레이 모듈 (NIP-01 + PostgreSQL 영구 저장)
 * HTTP 서버와 동일한 포트에서 WebSocket 연결을 받아 Nostr 이벤트를 저장·중계합니다.
 */

const { WebSocketServer } = require("ws");
const { Pool } = require("pg");
const { validateEvent, verifyEvent, matchFilters } = require("nostr-tools");

let pool = null;
// DATABASE_URL이 없는 로컬 테스트 환경을 위한 인메모리 폴백 저장소
const memoryEvents = new Map();

/**
 * PostgreSQL 연결 풀을 초기화하고 nostr_events 테이블을 생성합니다.
 */
async function initRelayStorage() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.log("[Relay] DATABASE_URL이 없어 인메모리 모드로 동작합니다.");
    return false;
  }

  const useSsl = !dbUrl.includes("railway.internal") && !dbUrl.includes("localhost") && !dbUrl.includes("127.0.0.1");
  pool = new Pool({
    connectionString: dbUrl,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS nostr_events (
      id TEXT PRIMARY KEY,
      pubkey TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      kind INTEGER NOT NULL,
      tags JSONB NOT NULL,
      p_tags TEXT[] NOT NULL DEFAULT '{}',
      content TEXT NOT NULL,
      sig TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_nostr_events_created_at ON nostr_events (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_nostr_events_kind_created ON nostr_events (kind, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_nostr_events_pubkey ON nostr_events (pubkey);
    CREATE INDEX IF NOT EXISTS idx_nostr_events_p_tags ON nostr_events USING GIN (p_tags);
  `);

  console.log("[Relay] PostgreSQL 저장소 초기화 완료 (nostr_events 테이블 준비됨)");
  return true;
}

/**
 * 이벤트에서 #p 태그 값 배열을 추출합니다.
 */
function extractPTags(tags) {
  if (!Array.isArray(tags)) return [];
  return tags
    .filter((t) => Array.isArray(t) && t[0] === "p" && typeof t[1] === "string")
    .map((t) => t[1]);
}

/**
 * Nostr 이벤트를 DB(또는 인메모리)에 저장합니다.
 */
async function saveEvent(event) {
  if (pool) {
    const pTags = extractPTags(event.tags);
    await pool.query(
      `INSERT INTO nostr_events (id, pubkey, created_at, kind, tags, p_tags, content, sig)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::text[], $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [
        event.id,
        event.pubkey,
        event.created_at,
        event.kind,
        JSON.stringify(event.tags),
        pTags,
        event.content,
        event.sig,
      ]
    );
  } else {
    memoryEvents.set(event.id, event);
  }
}

/**
 * 단일 NIP-01 필터 조건에 맞는 이벤트를 조회합니다.
 */
async function querySingleFilter(filter) {
  const limit = Math.min(Number(filter.limit) || 50, 200);

  if (!pool) {
    const list = Array.from(memoryEvents.values())
      .filter((ev) => matchFilters([filter], ev))
      .sort((a, b) => b.created_at - a.created_at);
    return list.slice(0, limit);
  }

  const conditions = [];
  const params = [];

  if (Array.isArray(filter.ids) && filter.ids.length > 0) {
    params.push(filter.ids);
    conditions.push(`id = ANY($${params.length}::text[])`);
  }
  if (Array.isArray(filter.authors) && filter.authors.length > 0) {
    params.push(filter.authors);
    conditions.push(`pubkey = ANY($${params.length}::text[])`);
  }
  if (Array.isArray(filter.kinds) && filter.kinds.length > 0) {
    params.push(filter.kinds.map(Number));
    conditions.push(`kind = ANY($${params.length}::int[])`);
  }
  if (Array.isArray(filter["#p"]) && filter["#p"].length > 0) {
    params.push(filter["#p"]);
    conditions.push(`p_tags && $${params.length}::text[]`);
  }
  if (typeof filter.since === "number") {
    params.push(filter.since);
    conditions.push(`created_at >= $${params.length}`);
  }
  if (typeof filter.until === "number") {
    params.push(filter.until);
    conditions.push(`created_at <= $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  params.push(limit);

  const sql = `
    SELECT id, pubkey, created_at, kind, tags, content, sig
    FROM nostr_events
    ${whereClause}
    ORDER BY created_at DESC
    LIMIT $${params.length}
  `;

  const result = await pool.query(sql, params);
  return result.rows.map((row) => ({
    id: row.id,
    pubkey: row.pubkey,
    created_at: Number(row.created_at),
    kind: Number(row.kind),
    tags: row.tags,
    content: row.content,
    sig: row.sig,
  }));
}

/**
 * 다중 필터 배열에 대해 중복 제거된 이벤트 목록을 조회합니다.
 */
async function queryEvents(filters) {
  const map = new Map();
  for (const f of filters) {
    if (!f || typeof f !== "object") continue;
    const rows = await querySingleFilter(f);
    for (const ev of rows) {
      map.set(ev.id, ev);
    }
  }
  return Array.from(map.values()).sort((a, b) => b.created_at - a.created_at);
}

/**
 * 저장소 상태 통계를 반환합니다 (헬스체크용).
 */
async function getRelayStats() {
  if (!pool) {
    return { storage: "memory", event_count: memoryEvents.size };
  }
  const res = await pool.query("SELECT COUNT(*)::int AS cnt FROM nostr_events");
  return { storage: "postgresql", event_count: res.rows[0].cnt };
}

/**
 * HTTP 서버에 WebSocket Nostr 릴레이를 연결합니다.
 */
function attachNostrRelay(httpServer) {
  const wss = new WebSocketServer({ server: httpServer });
  // 연결된 클라이언트별 구독 정보: Map<ws, Map<subId, filters[]>>
  const clients = new Map();

  wss.on("connection", (ws) => {
    const subs = new Map();
    clients.set(ws, subs);
    ws.isAlive = true;

    ws.on("pong", () => {
      ws.isAlive = true;
    });

    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf-8"));
      } catch {
        ws.send(JSON.stringify(["NOTICE", "잘못된 JSON 형식입니다."]));
        return;
      }

      if (!Array.isArray(msg) || msg.length < 2) {
        ws.send(JSON.stringify(["NOTICE", "유효하지 않은 Nostr 메시지입니다."]));
        return;
      }

      const [type, ...rest] = msg;

      if (type === "EVENT") {
        const event = rest[0];
        if (!event || !validateEvent(event) || !verifyEvent(event)) {
          const evId = event?.id || "";
          ws.send(JSON.stringify(["OK", evId, false, "invalid: 이벤트 서명 또는 형식이 올바르지 않습니다."]));
          return;
        }
        try {
          await saveEvent(event);
          ws.send(JSON.stringify(["OK", event.id, true, ""]));

          // 실시간 구독 중인 클라이언트들에게 브로드캐스트
          for (const [clientWs, clientSubs] of clients.entries()) {
            if (clientWs.readyState !== 1) continue;
            for (const [subId, filters] of clientSubs.entries()) {
              if (matchFilters(filters, event)) {
                clientWs.send(JSON.stringify(["EVENT", subId, event]));
              }
            }
          }
        } catch (err) {
          ws.send(JSON.stringify(["OK", event.id, false, `error: ${err.message}`]));
        }
      } else if (type === "REQ") {
        const [subId, ...filters] = rest;
        if (!subId || typeof subId !== "string") {
          ws.send(JSON.stringify(["NOTICE", "구독 ID가 필요합니다."]));
          return;
        }
        subs.set(subId, filters);
        try {
          const events = await queryEvents(filters);
          for (const ev of events) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify(["EVENT", subId, ev]));
            }
          }
          if (ws.readyState === 1) {
            ws.send(JSON.stringify(["EOSE", subId]));
          }
        } catch (err) {
          ws.send(JSON.stringify(["NOTICE", `조회 오류: ${err.message}`]));
        }
      } else if (type === "CLOSE") {
        const subId = rest[0];
        if (subId) subs.delete(subId);
      }
    });

    ws.on("close", () => {
      clients.delete(ws);
    });
  });

  // 30초마다 연결 상태 확인 (죽은 소켓 정리)
  const interval = setInterval(() => {
    for (const ws of clients.keys()) {
      if (ws.isAlive === false) {
        clients.delete(ws);
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);

  wss.on("close", () => clearInterval(interval));
  console.log("[Relay] WebSocket Nostr 릴레이가 HTTP 서버에 마운트되었습니다.");
  return wss;
}

module.exports = {
  initRelayStorage,
  attachNostrRelay,
  saveEvent,
  queryEvents,
  getRelayStats,
};
