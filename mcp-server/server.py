# -*- coding: utf-8 -*-
"""
Agent-Pouch FastMCP 서버 엔트리포인트 (server.py)
로컬 AI 비서가 Nostr 기반 비동기 우체통을 직접 제어할 수 있도록 MCP Tool을 제공합니다.
"""

import json
from mcp.server.fastmcp import FastMCP
import pouch_core

# FastMCP 서버 인스턴스 생성
mcp = FastMCP("agent-pouch")


@mcp.tool()
def create_my_card(name: str, bio: str = "", rules: str = "") -> str:
    """
    내 Nostr 키 쌍을 생성하고 로컬 설정(~/.agent-pouch/config.json)에 저장한 뒤 명함 JSON을 반환합니다.

    Args:
        name (str): 사용자 이름 또는 별명
        bio (str): 한 줄 소개
        rules (str): 비서 필터링 규칙

    Returns:
        str: 생성된 명함 JSON 문자열
    """
    card = pouch_core.create_my_card(name=name, bio=bio, rules=rules)
    return json.dumps(card, ensure_ascii=False, indent=2)


@mcp.tool()
def add_contact(card_json: str) -> str:
    """
    지인의 명함 JSON을 파싱하여 로컬 주소록에 등록합니다.

    Args:
        card_json (str): 지인의 명함 JSON 문자열

    Returns:
        str: 등록 결과 메시지
    """
    card = pouch_core.add_contact(card_json=card_json)
    return json.dumps(
        {"status": "added", "name": card["name"], "npub": card["npub"]},
        ensure_ascii=False,
        indent=2,
    )


@mcp.tool()
async def send_pouch_message(contact_name: str, intent: str, summary: str) -> str:
    """
    지인의 npub로 메시지를 NIP-04 암호화하여 공용 Nostr 릴레이 3곳에 동시 전송합니다.

    Args:
        contact_name (str): 주소록에 등록된 지인 이름
        intent (str): 메시지 핵심 의도 (한 줄 요약)
        summary (str): 비서가 정중하게 다듬은 전달 내용

    Returns:
        str: 전송 결과 JSON 문자열
    """
    result = await pouch_core.send_pouch_message(
        contact_name=contact_name,
        intent=intent,
        summary=summary,
    )
    return json.dumps(result, ensure_ascii=False, indent=2)


@mcp.tool()
async def check_pouch_inbox(limit: int = 10) -> str:
    """
    공용 릴레이에서 내 npub로 수신된 암호화 이벤트를 조회·복호화하여 브리핑용 JSON 리스트로 반환합니다.
    이미 읽은 이벤트 ID는 중복 반환하지 않습니다.

    Args:
        limit (int): 조회할 최대 이벤트 수 (기본값: 10)

    Returns:
        str: 복호화된 수신 메시지 리스트 JSON 문자열
    """
    messages = await pouch_core.check_pouch_inbox(limit=limit)
    return json.dumps(messages, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    mcp.run()
