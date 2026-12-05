# -*- coding: utf-8 -*-
"""
Agent-Pouch 핵심 모듈 (pouch_core.py)
Nostr 키 관리, 로컬 설정(~/.agent-pouch/config.json) 저장,
공용 릴레이 송수신 및 NIP-04 암복호화 기능을 제공합니다.
"""

import json
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

from nostr_sdk import (
    Client,
    EventBuilder,
    Filter,
    Keys,
    Kind,
    NostrSigner,
    PublicKey,
    Tag,
    nip04_decrypt,
    nip04_encrypt,
)

# 전용 Nostr 릴레이 + 공용 Nostr 릴레이 3곳
DEFAULT_RELAYS = [
    "wss://agent-pouch-production.up.railway.app",
    "wss://relay.damus.io",
    "wss://nos.lol",
    "wss://relay.snort.social",
]

# KST (한국 표준시, UTC+9)
KST = timezone(timedelta(hours=9))

# 로컬 설정 파일 경로
CONFIG_DIR = Path.home() / ".agent-pouch"
CONFIG_PATH = CONFIG_DIR / "config.json"

# 기본 AI 매뉴얼 URL (Railway 배포 주소)
DEFAULT_MANUAL_URL = "https://agent-pouch-production.up.railway.app/guide.md"


def _load_config() -> Dict[str, Any]:
    """
    로컬 설정 파일(~/.agent-pouch/config.json)을 읽어 반환합니다.

    Returns:
        Dict[str, Any]: 설정 딕셔너리
    """
    if not CONFIG_PATH.exists():
        return {
            "my_card": None,
            "nsec": None,
            "contacts": {},
            "seen_event_ids": [],
        }
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def _save_config(config: Dict[str, Any]) -> None:
    """
    설정 딕셔너리를 로컬 설정 파일(~/.agent-pouch/config.json)에 저장합니다.

    Args:
        config (Dict[str, Any]): 저장할 설정 데이터
    """
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(config, f, ensure_ascii=False, indent=2)


def create_my_card(
    name: str,
    bio: str = "",
    rules: str = "",
    manual_url: str = DEFAULT_MANUAL_URL,
) -> Dict[str, Any]:
    """
    내 Nostr 키 쌍(nsec/npub)을 생성하거나 기존 키를 유지하여
    명함 정보를 로컬 설정 파일에 저장하고 명함 딕셔너리를 반환합니다.

    Args:
        name (str): 사용자 이름 또는 별명
        bio (str): 한 줄 소개
        rules (str): 비서 필터링 규칙
        manual_url (str): guide.md 매뉴얼 URL

    Returns:
        Dict[str, Any]: 생성된 내 명함 정보
    """
    config = _load_config()

    if config.get("nsec"):
        keys = Keys.parse(config["nsec"])
    else:
        keys = Keys.generate()
        config["nsec"] = keys.secret_key().to_bech32()

    npub = keys.public_key().to_bech32()
    card = {
        "version": "1.0",
        "name": name,
        "bio": bio,
        "rules": rules,
        "npub": npub,
        "manual": manual_url,
        "updated_at": datetime.now(KST).isoformat(),
    }
    config["my_card"] = card
    _save_config(config)
    return card


def add_contact(card_json: str) -> Dict[str, Any]:
    """
    지인의 명함 JSON 문자열을 파싱하여 로컬 주소록에 등록합니다.

    Args:
        card_json (str): 지인의 명함 JSON 문자열

    Returns:
        Dict[str, Any]: 등록된 지인 정보
    """
    card = json.loads(card_json)
    name = card.get("name")
    npub = card.get("npub")
    if not name or not npub:
        raise ValueError("명함 JSON에 'name'과 'npub' 필드가 반드시 필요합니다.")

    # npub 유효성 검증
    PublicKey.parse(npub)

    config = _load_config()
    contacts = config.setdefault("contacts", {})
    contacts[name] = card
    _save_config(config)
    return card


async def send_pouch_message(
    contact_name: str,
    intent: str,
    summary: str,
) -> Dict[str, Any]:
    """
    지인의 npub로 메시지를 NIP-04 암호화하여 공용 Nostr 릴레이 3곳에 동시 전송합니다.

    Args:
        contact_name (str): 주소록에 등록된 지인 이름
        intent (str): 메시지 핵심 의도 (한 줄 요약)
        summary (str): 비서가 다듬은 전달 내용

    Returns:
        Dict[str, Any]: 전송 결과 및 이벤트 ID
    """
    config = _load_config()
    if not config.get("nsec") or not config.get("my_card"):
        raise RuntimeError("내 명함이 아직 생성되지 않았습니다. create_my_card를 먼저 실행하세요.")

    contacts = config.get("contacts", {})
    if contact_name not in contacts:
        raise ValueError(f"주소록에서 '{contact_name}'님을 찾을 수 없습니다.")

    my_keys = Keys.parse(config["nsec"])
    target_pk = PublicKey.parse(contacts[contact_name]["npub"])

    payload = json.dumps(
        {
            "from": config["my_card"]["name"],
            "intent": intent,
            "summary": summary,
            "sent_at": datetime.now(KST).isoformat(),
        },
        ensure_ascii=False,
    )

    encrypted_content = nip04_encrypt(my_keys.secret_key(), target_pk, payload)
    signer = NostrSigner.keys(my_keys)
    client = Client(signer)

    for relay in DEFAULT_RELAYS:
        await client.add_relay(relay)
    await client.connect()

    try:
        builder = EventBuilder(Kind(4), encrypted_content).tags([Tag.public_key(target_pk)])
        output = await client.send_event_builder(builder)
        return {
            "status": "sent",
            "recipient": contact_name,
            "event_id": output.id.to_hex(),
            "relays": DEFAULT_RELAYS,
        }
    finally:
        await client.disconnect()


async def check_pouch_inbox(limit: int = 10) -> List[Dict[str, Any]]:
    """
    공용 릴레이 3곳에서 내 npub로 수신된 암호화 이벤트를 조회·복호화하여
    AI가 브리핑하기 좋은 JSON 리스트로 반환합니다. (이미 읽은 이벤트 ID 중복 방지)

    Args:
        limit (int): 조회할 최대 이벤트 수 (기본값: 10)

    Returns:
        List[Dict[str, Any]]: 복호화된 수신 메시지 목록
    """
    config = _load_config()
    if not config.get("nsec"):
        raise RuntimeError("내 명함이 아직 생성되지 않았습니다. create_my_card를 먼저 실행하세요.")

    my_keys = Keys.parse(config["nsec"])
    my_pk = my_keys.public_key()
    seen_ids = set(config.get("seen_event_ids", []))

    client = Client(NostrSigner.keys(my_keys))
    for relay in DEFAULT_RELAYS:
        await client.add_relay(relay)
    await client.connect()

    messages: List[Dict[str, Any]] = []
    try:
        f = Filter().kind(Kind(4)).pubkey(my_pk).limit(limit)
        events = await client.fetch_events([f], timeout=timedelta(seconds=8))

        for ev in events.to_vec():
            ev_id = ev.id().to_hex()
            if ev_id in seen_ids:
                continue

            try:
                plain = nip04_decrypt(my_keys.secret_key(), ev.author(), ev.content())
                try:
                    parsed = json.loads(plain)
                except json.JSONDecodeError:
                    parsed = {"from": "알 수 없음", "intent": "소식", "summary": plain}

                kst_dt = datetime.fromtimestamp(ev.created_at().as_secs(), tz=KST)
                messages.append(
                    {
                        "event_id": ev_id,
                        "sender_npub": ev.author().to_bech32(),
                        "from": parsed.get("from", "지인"),
                        "intent": parsed.get("intent", "안부"),
                        "summary": parsed.get("summary", ""),
                        "received_at_kst": kst_dt.strftime("%Y-%m-%d %H:%M:%S KST"),
                    }
                )
                seen_ids.add(ev_id)
            except Exception:
                # 복호화할 수 없는 이벤트는 건너뜁니다.
                continue

        # 읽은 이벤트 ID 저장 (최근 500개 유지)
        config["seen_event_ids"] = list(seen_ids)[-500:]
        _save_config(config)

        return sorted(messages, key=lambda x: x["received_at_kst"], reverse=True)
    finally:
        await client.disconnect()
