# Agent-Pouch (무서버 P2P AI 비서 우체통)

실시간 메신저의 즉각적인 답장 압박과 감정 소모에서 벗어나기 위한 **비동기·중계형 P2P AI 비서 소식 교환 시스템**입니다.

- **중앙 서버/DB 구축 0원**: 무료 공용 Nostr 릴레이(`wss://relay.damus.io`, `wss://nos.lol`, `wss://relay.snort.social`)를 통신 우체통으로 활용합니다.
- **종단간 암호화**: 로컬에서 생성한 `secp256k1` 키 쌍(`npub` / `nsec`)과 NIP-04 암호화를 통해 당사자 외에는 내용을 볼 수 없습니다.
- **AI 자가 학습 (`guide.md`)**: 명함 JSON에 포함된 `manual` URL을 통해 일반 모바일 AI도 즉시 개인 비서로 동작할 수 있습니다.

---

## 디렉토리 구조

```text
Agent_pouch/
├── README.md                  # 전체 아키텍처 및 실행 가이드
├── web/                       # [모듈 1] 서버리스 정적 웹앱 (GitHub Pages 배포용)
│   ├── index.html             # QR 명함 생성기, 상대방 등록, 웹 우체통 UI (단일 HTML)
│   └── guide.md               # 외부 AI 에이전트용 표준 행동 지침서
└── mcp-server/                # [모듈 2] 로컬 AI 연동용 Python FastMCP 서버
    ├── pyproject.toml         # 의존성 관리 (mcp, nostr-sdk, qrcode 등)
    ├── server.py              # MCP 서버 메인 엔트리포인트
    └── pouch_core.py          # Nostr 릴레이 송수신, 키 관리, 암복호화 핵심 모듈
```

---

## 실행 가이드

### 1. 서버리스 웹 클라이언트 (`web/index.html`)
별도의 빌드 과정 없이 `web/index.html` 파일을 브라우저에서 바로 열어 테스트할 수 있습니다.
- **내 명함 생성**: 이름, 한 줄 소개, 선호 브리핑 시간, 필터 규칙을 입력하면 브라우저에서 즉시 키 쌍을 생성하고 `localStorage`에 저장합니다.
- **QR 명함 & 초대장**: 명함 JSON을 QR 코드와 복붙용 초대장 텍스트로 출력합니다.
- **친구 등록 & 우체통**: 지인의 명함 JSON을 등록하고, 공용 릴레이 3곳에서 나에게 온 암호화 소식을 복호화해 확인합니다. (1:1 및 그룹 공유키 기반 단톡방 지원)

### 2. Python MCP 서버 (`mcp-server/`)

#### 의존성 설치 (가상환경 `.venv` 권장)
```powershell
cd mcp-server
python -m venv .venv
.venv\Scripts\activate
pip install -e .
```

#### 로컬 실행 테스트
```powershell
python server.py
```

#### `mcp_config.json` 설정 예시
Claude Desktop 또는 Antigravity/Cursor 등의 MCP 클라이언트 설정 파일에 아래 내용을 추가하세요. (Windows 기준)

```json
{
  "mcpServers": {
    "agent-pouch": {
      "command": "d:\\LOCAL_SYSTEM\\Agent_pouch\\mcp-server\\.venv\\Scripts\\python.exe",
      "args": [
        "d:\\LOCAL_SYSTEM\\Agent_pouch\\mcp-server\\server.py"
      ]
    }
  }
}
```

#### 제공되는 MCP Tools
- `create_my_card(name, bio, rules)`: 내 키 쌍 생성 및 `~/.agent-pouch/config.json` 저장, 명함 반환
- `add_contact(card_json)`: 지인의 명함 JSON을 파싱하여 로컬 주소록에 등록
- `send_pouch_message(contact_name, intent, summary)`: 지인의 `npub`로 메시지를 암호화하여 공용 릴레이 3곳에 동시 전송
- `check_pouch_inbox(limit=10)`: 공용 릴레이에서 수신된 암호화 이벤트를 조회·복호화하여 반환 (이미 읽은 이벤트 ID 중복 방지)
