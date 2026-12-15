import asyncio
import io
import secrets
import subprocess
import time
import uuid
import wave
from datetime import timedelta
from unittest.mock import AsyncMock, patch
from urllib.parse import quote

import pytest
from PIL import Image
from sqlalchemy import select
from starlette.requests import ClientDisconnect, Request

import config
from database.db import async_session
from database.messaging_models import MessagingAttachment, MessagingDelivery
from database.models import BrowserSession, ExternalIdentity
from services import browser_login
from services.messenger_media import PENDING_TTL, _ffmpeg, _voice, purge
from services.messenger_notifications import claim, deliver
from services.messaging.access import now
from tests.conftest import login
from tests.test_auth import build_init_data

BASE = "/api/messenger"


async def group(client, world):
    owner, recipient = world["leader_moscow"], world["coordinator"]
    login(owner)
    r = await client.post(
        BASE + "/conversations",
        json={"kind": "group", "title": "Учебная группа", "member_ids": [recipient.id]},
    )
    assert r.status_code == 200, r.text
    address = f"{BASE}/conversations/{r.json()['id']}"
    login(recipient)
    assert (await client.post(address + "/accept")).status_code == 200
    login(owner)
    return address


async def test_custom_text_limit_applies_to_capabilities_sends_and_edits(client, world, monkeypatch):
    address = await group(client, world)
    monkeypatch.setattr(config, "MESSENGER_TEXT_LIMIT", 3)
    capabilities = await client.get(BASE + "/capabilities")
    assert capabilities.json()["max_text"] == 3
    messages = address + "/messages"
    payload = {"client_message_id": "unicode-boundary", "text": "Я📝Ёю"}
    assert (await client.post(messages, json=payload)).status_code == 422
    payload["text"] = " Я📝Ё "
    sent = await client.post(messages, json=payload)
    assert sent.status_code == 200 and sent.json()["text"] == "Я📝Ё"
    message = messages + "/" + str(sent.json()["id"])
    version = sent.json()["version"]
    assert (await client.patch(message, json={"text": "Юё📝я", "version": version})).status_code == 422
    edited = await client.patch(message, json={"text": "Юё📝", "version": version})
    assert edited.status_code == 200 and edited.json()["text"] == "Юё📝"


def wav_payload(seconds=1, rate=8000):
    out = io.BytesIO()
    with wave.open(out, "wb") as stream:
        stream.setparams((1, 2, rate, 0, "NONE", "PCM"))
        stream.writeframes(b"\0\0" * (seconds * rate))
    return out.getvalue()


@pytest.mark.parametrize("suffix,codec,fmt", [(".webm", "libopus", "webm"), (".mp4", "aac", "mp4")])
def test_actual_browser_audio_container_is_decoded_and_limited(suffix, codec, fmt, monkeypatch):
    binary = _ffmpeg()
    if not binary:
        pytest.skip("Set MESSENGER_FFMPEG_PATH or install ffmpeg for compressed voice acceptance")
    args = [binary, "-loglevel", "error", "-nostdin", "-f", "wav", "-i", "pipe:0", "-c:a", codec]
    if fmt == "mp4":
        args += ["-movflags", "frag_keyframe+empty_moov"]
    voice = subprocess.run(
        args + ["-f", fmt, "pipe:1"],
        input=wav_payload(2),
        capture_output=True,
        check=True,
        timeout=15,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout
    with wave.open(io.BytesIO(_voice(voice, suffix))) as stream:
        assert stream.getframerate() == 16000 and stream.getnchannels() == 1
        assert 1.8 < stream.getnframes() / stream.getframerate() < 2.3
    monkeypatch.setattr(config, "MESSENGER_VOICE_SECONDS", 1)
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as invalid:
        _voice(voice, suffix)
    assert invalid.value.status_code == 422


async def upload(client, address, name, data, kind="file"):
    return await client.post(
        address + "/attachments",
        params={"kind": kind},
        content=data,
        headers={"X-Upload-Name": quote(name)},
    )


async def test_interrupted_attachment_is_discarded_and_retry_succeeds(client, world, monkeypatch):
    address = await group(client, world)
    original = Request.stream

    async def interrupted(request):
        if request.url.path == address + "/attachments":
            yield b"partial"
            raise ClientDisconnect()
        async for part in original(request):
            yield part

    with monkeypatch.context() as scoped:
        scoped.setattr(Request, "stream", interrupted)
        with patch("services.messenger_media.write_private_file") as write_file:
            response = await upload(client, address, "lesson.txt", b"partial upload")
            assert response.status_code == 499
            write_file.assert_not_called()
    async with async_session() as session:
        assert await session.scalar(select(MessagingAttachment.id)) is None

    retry = await upload(client, address, "lesson.txt", b"complete upload")
    assert retry.status_code == 200
    async with async_session() as session:
        stored = (await session.scalars(select(MessagingAttachment.id))).all()
    assert stored == [retry.json()["id"]]


async def test_file_roundtrip_ranges_isolation_and_withdrawal(client, world):
    address = await group(client, world)
    content = "Учебная личная заметка".encode()
    res = await upload(client, address, "Заметка.txt", content)
    assert res.status_code == 200, res.text
    aid = res.json()["id"]
    path = config.STORAGE_DIR / "messaging" / (aid + ".bin")
    assert content not in path.read_bytes()
    url = address + "/attachments/" + aid
    alternate_url = address + "/attachments/" + str(uuid.UUID(hex=aid))
    assert (await client.get(alternate_url)).status_code == 404
    assert (await client.delete(alternate_url)).status_code == 404
    login(world["coordinator"])
    with patch("services.messenger_media._file_path") as storage_path:
        assert (await client.get(url)).status_code == 404
        assert (await client.delete(url)).status_code == 404
        storage_path.assert_not_called()
    login(world["leader_moscow"])
    body = {"client_message_id": "pending-test-001", "attachment_ids": [aid], "text": "Файл"}
    headers = {"Idempotency-Key": "messenger-registration-001"}
    resp = await client.post(address + "/messages", json=body, headers=headers)
    assert resp.status_code == 200, resp.text
    message = resp.json()
    assert (await client.delete(url)).status_code == 404
    assert (await client.post(address + "/messages", json=body, headers=headers)).json()[
        "id"
    ] == message["id"]
    login(world["coordinator"])
    resp = await client.get(url, headers={"Range": "bytes=2-6"})
    assert resp.status_code == 206 and resp.content == content[2:7]
    assert resp.headers["content-range"] == f"bytes 2-6/{len(content)}"
    assert (
        "no-store" in resp.headers["cache-control"]
        and "attachment" in resp.headers["content-disposition"]
    )
    assert (await client.get(url, headers={"Range": "bytes=-2"})).content == content[-2:]
    assert (await client.get(url, headers={"Range": "bytes=9999-"})).status_code == 416
    # A supervisor outside this private group cannot see the URL or its range length.
    login(world["superuser"])
    assert (await client.get(url, headers={"Range": "bytes=-1"})).status_code == 404
    login(world["leader_moscow"])
    assert (await client.delete(address + f"/members/{world['coordinator'].id}")).status_code == 200
    login(world["coordinator"])
    assert (await client.get(url)).status_code == 404
    assert (await client.get(address + "/events")).status_code == 404
    login(world["leader_moscow"])
    res = await client.request(
        "DELETE", address + "/messages/" + str(message["id"]), json={"version": message["version"]}
    )
    assert res.status_code == 200, res.text
    assert (await client.get(url)).status_code == 404
    async with async_session() as session:
        await purge(session)
    assert not path.exists()


async def test_cache_hit_and_administrator_view_never_disclose_chat(client, world, monkeypatch):
    address = await group(client, world)
    reader = world["coordinator"]
    login(reader)
    body = {"text": "Синтетическое сообщение", "client_message_id": "stable-client-message"}
    headers = {"Idempotency-Key": "stable-api-messenger-key"}
    assert (await client.post(address + "/messages", headers=headers, json=body)).status_code == 200
    login(world["leader_moscow"])
    assert (await client.delete(address + f"/members/{reader.id}")).status_code == 200
    login(reader)
    assert (await client.post(address + "/messages", headers=headers, json=body)).status_code == 404
    login(world["leader_moscow"])
    assert (
        await client.get(BASE + "/summary", headers={"X-Messenger-Actor": str(reader.id)})
    ).status_code == 403
    monkeypatch.setattr(
        world["leader_moscow"], "_impersonated_by", world["superuser"], raising=False
    )
    for path in [
        "/conversations",
        "/summary",
        "/search",
        "/contacts",
        "/blocks",
        "/contexts",
        "/capabilities",
    ]:
        assert (await client.get(BASE + path)).status_code == 403
    for suffix in [
        "/messages",
        "/events",
        "/presence",
        "/attachments/abcd",
        "/receipts/stable-client-message",
    ]:
        assert (await client.get(address + suffix)).status_code == 403
    monkeypatch.setattr(config, "MESSENGER_ENABLED", False)
    assert (await client.get(BASE + "/capabilities")).status_code == 404
    assert "microphone=()" in (await client.get("/")).headers["permissions-policy"]


async def test_upload_validation_cancel_expiry_and_voice(client, world, monkeypatch):
    address = await group(client, world)
    invalid = await upload(client, address, "Картинка.png", b"not an image", "image")
    assert invalid.status_code == 400
    assert (await upload(client, address, "Анимация.svg", b"<svg/>", "image")).status_code == 415
    assert (await upload(client, address, "Документ.docx", b"bad zip")).status_code == 400
    png = io.BytesIO()
    Image.new("RGB", (4, 3), "gold").save(png, format="PNG")
    uploaded = await upload(client, address, "Фото.png", png.getvalue(), "image")
    assert uploaded.status_code == 200 and uploaded.json()["mime_type"].startswith("image/")
    imgurl = address + "/attachments/" + uploaded.json()["id"]
    imgpath = config.STORAGE_DIR / "messaging" / (uploaded.json()["id"] + ".bin")
    assert (await client.delete(imgurl)).status_code == 200
    assert not imgpath.exists()
    assert (await client.delete(imgurl)).status_code == 404
    assert (await client.get(imgurl)).status_code == 404
    monkeypatch.setattr(config, "MESSENGER_VOICE_SECONDS", 1)
    short = await upload(client, address, "Голос.wav", wav_payload(), "voice")
    assert short.status_code == 200, short.text
    assert (await upload(client, address, "Голос.wav", wav_payload(2), "voice")).status_code == 422
    monkeypatch.setattr(config, "MESSENGER_FILE_BYTES", 7)
    assert (await upload(client, address, "a.txt", b"12345678")).status_code == 413
    async with async_session() as session:
        item = await session.get(MessagingAttachment, short.json()["id"])
        item.created_at = now() - PENDING_TTL - timedelta(seconds=1)
        await session.commit()
        await purge(session)
        assert not await session.get(MessagingAttachment, item.id)


async def test_realtime_reauths_session_and_delivers_committed_change(client, world, session):
    address = await group(client, world)
    from api.main import app
    from api.auth import get_current_user

    app.dependency_overrides.pop(get_current_user)
    secret = secrets.token_urlsafe(32)
    browser = BrowserSession(
        secret_hash=browser_login.digest(secret),
        code="000001",
        expires_at=int(time.time()) + 600,
        user_id=world["coordinator"].id,
    )
    session.add(browser)
    await session.commit()
    client.cookies.set(browser_login.COOKIE_NAME, secret)
    cursor = (await client.get(address)).json()["cursor"]
    task = asyncio.create_task(client.get(address + "/events", params={"after": cursor, "wait": 3}))
    await asyncio.sleep(0.2)
    leader = {"Authorization": "tma " + build_init_data()}
    response = await client.post(
        address + "/messages",
        headers=leader,
        json={"text": "Учебный сигнал", "client_message_id": "signal-two-sessions"},
    )
    assert response.status_code == 200, response.text
    observed = await task
    assert (
        observed.status_code == 200
        and observed.json()["events"][-1]["message_id"] == response.json()["id"]
    )
    task = asyncio.create_task(
        client.get(address + "/events", params={"after": observed.json()["cursor"], "wait": 1})
    )
    await asyncio.sleep(0.15)
    await session.delete(browser)
    await session.commit()
    assert (await task).status_code == 401


@pytest.mark.parametrize("in_list,notifications", [(False, False), (True, False), (False, True), (True, True)])
async def test_split_preview_does_not_expose_disabled_channel(client, world, in_list, notifications):
    address = await group(client, world)
    sent = await client.post(
        address + "/messages", json={"client_message_id": "preview-test", "text": "Учебный текст"}
    )
    assert sent.status_code == 200
    login(world["coordinator"])
    selected = {"list_preview": in_list, "notification_preview": notifications}
    response = await client.patch(address + "/preferences", json=selected)
    assert response.status_code == 200, response.text
    room = response.json()
    assert all(room[key] is enabled for key, enabled in selected.items())
    assert room["preview"] is (in_list and notifications)
    assert room["last_preview"] == ("Учебный текст" if in_list else "")
    summary = (await client.get(BASE + "/summary")).json()
    assert summary["items"][0]["preview"] == ("Учебный текст" if notifications else "")
    async with async_session() as s:
        ticket = await claim(s)
    provider = AsyncMock(return_value=True)
    await deliver(ticket, provider=provider)
    assert ("Учебный текст" in provider.await_args.args[1]) is notifications
    legacy = await client.patch(address + "/preferences", json={"preview": False})
    assert not legacy.json()["list_preview"] and not legacy.json()["notification_preview"]


async def test_sound_change_keeps_preview_disabled_on_other_device(client, world):
    address = await group(client, world)
    login(world["coordinator"])
    url = address + "/preferences"
    assert (await client.patch(url, json={"preview": True})).status_code == 200
    assert (await client.patch(url, json={"notification_preview": False})).status_code == 200
    result = await client.patch(url, json={"sound": True})
    assert result.status_code == 200
    updated = result.json()
    assert updated["sound"] and updated["list_preview"]
    assert not updated["notification_preview"] and not updated["preview"]


async def test_quote_reveals_author_and_file_type_only_while_visible(client, world):
    address = await group(client, world)
    file = await upload(client, address, "отчёт.txt", b"sample")
    sent = await client.post(
        address + "/messages",
        json={"client_message_id": "quote-file", "attachment_ids": [file.json()["id"]]},
    )
    mid = sent.json()["id"]
    login(world["coordinator"])
    reply = await client.post(
        address + "/messages",
        json={"client_message_id": "reply-file", "text": "Да", "reply_to_id": mid},
    )
    quote = reply.json()["reply"]
    assert quote["author_name"] == world["leader_moscow"].full_name
    assert quote["attachment"]["mime_type"] == "text/plain"
    login(world["leader_moscow"])
    removed = await client.request("DELETE", address + f"/messages/{mid}", json={"version": 1})
    assert removed.status_code == 200
    login(world["coordinator"])
    page = (await client.get(address + "/messages?start_unread=true")).json()
    assert page["items"][-1]["reply"] == {"id": mid, "deleted": True, "text": ""}
    assert page["first_unread"] is None


async def test_muted_revoked_and_leased_external_notifications(client, world):
    address = await group(client, world)
    recipient = world["coordinator"]
    login(recipient)
    assert (
        await client.patch(address + "/preferences", json={"notify_mode": "mentions"})
    ).status_code == 200
    login(world["leader_moscow"])

    async def publish(key, ids):
        response = await client.post(
            address + "/messages",
            json={"text": "Частный учебный текст", "client_message_id": key, "mention_ids": ids},
        )
        assert response.status_code == 200, response.text

    await publish("no-mention", [])
    login(recipient)
    summary = (await client.get(BASE + "/summary")).json()
    assert summary["unread"] == 1 and summary["items"][0]["notify_unread"] == 0
    assert not summary["items"][0]["pending_inapp"]
    login(world["leader_moscow"])
    async with async_session() as s:
        assert await claim(s) is None
    await publish("with-mention", [recipient.id])
    login(recipient)
    summary = (await client.get(BASE + "/summary")).json()
    assert summary["unread"] == 2 and summary["items"][0]["notify_unread"] == 1
    assert summary["items"][0]["pending_inapp"]
    assert summary["items"][0]["preview"] == ""
    await client.patch(address + "/preferences", json={"preview": True})
    assert (await client.get(BASE + "/summary")).json()["items"][0][
        "preview"
    ] == "Частный учебный текст"
    first, second = await asyncio.gather(
        client.post(BASE + "/notifications/claim"), client.post(BASE + "/notifications/claim")
    )
    assert sorted(len(r.json()["items"]) for r in (first, second)) == [0, 1]
    after_claim = (await client.get(BASE + "/summary")).json()
    assert after_claim["unread"] == 2 and not after_claim["items"][0]["pending_inapp"]
    await client.patch(address + "/preferences", json={"preview": False})
    login(world["leader_moscow"])
    async with async_session() as s:
        ticket = await claim(s)
        assert ticket and await claim(s) is None
    provider = AsyncMock(return_value=True)
    await deliver(ticket, provider=provider)
    assert provider.await_args.args == (recipient.telegram_id, "Новое сообщение в личном кабинете.")
    await deliver(ticket, provider=provider)
    assert provider.await_count == 1
    await publish("revocation-with-pending-notification", [recipient.id])
    async with async_session() as s:
        ticket = await claim(s)
    assert (await client.delete(address + f"/members/{recipient.id}")).status_code == 200
    await deliver(ticket, provider=provider)
    assert provider.await_count == 1
    async with async_session() as s:
        assert (await s.get(MessagingDelivery, ticket[0])).state == "suppressed"


async def test_inapp_claim_uses_only_deliveries_matching_current_preferences(client, world):
    address = await group(client, world)
    recipient = world["coordinator"]

    async def preferences(mode):
        login(recipient)
        response = await client.patch(
            address + "/preferences", json={"notify_mode": mode, "preview": True}
        )
        assert response.status_code == 200, response.text

    async def publish(key, mention=False):
        login(world["leader_moscow"])
        response = await client.post(
            address + "/messages",
            json={
                "text": key,
                "client_message_id": "notification-" + key,
                "mention_ids": [recipient.id] if mention else [],
            },
        )
        assert response.status_code == 200, response.text
        return response.json()["seq"]

    async def claim_items():
        response = await client.post(BASE + "/notifications/claim")
        assert response.status_code == 200, response.text
        return [(r["notify_seq"], r["preview"], r["count"]) for r in response.json()["items"]]

    await preferences("mentions")
    a = await publish("A", mention=True)
    await publish("B")
    await preferences("all")
    assert await claim_items() == [(a, "A", 1)]
    assert await claim_items() == []

    c = await publish("C")
    d = await publish("D", mention=True)
    await preferences("mentions")
    assert await claim_items() == [(d, "D", 1)]
    assert await claim_items() == []
    await preferences("all")
    assert await claim_items() == [(c, "C", 1)]
    assert await claim_items() == []
    assert (await client.get(BASE + "/summary")).json()["unread"] == 4


async def test_vk_only_account_uses_same_message_in_its_browser_session(
    client, world, session, monkeypatch
):
    from services import vk_mini
    from tests.test_vk_mini import headers as vk_headers

    monkeypatch.setattr(vk_mini, "VK_MINI_APP_ID", "54848740")
    monkeypatch.setattr(vk_mini, "VK_MINI_APP_SECRET", "synthetic-mini-app-key-for-tests")
    user = world["coordinator"]
    user.telegram_id = None
    session.add(
        ExternalIdentity(provider=vk_mini.PROVIDER, subject="54848740:80001", user_id=user.id)
    )
    secret = secrets.token_urlsafe(32)
    session.add(
        BrowserSession(
            secret_hash=browser_login.digest(secret),
            code="000002",
            expires_at=int(time.time()) + 600,
            user_id=user.id,
        )
    )
    await session.commit()
    leader = {"Authorization": "tma " + build_init_data()}
    res = await client.post(
        BASE + "/conversations", headers=leader, json={"kind": "direct", "user_id": user.id}
    )
    assert res.status_code == 200, res.text
    address = BASE + "/conversations/" + str(res.json()["id"])
    assert (await client.post(address + "/accept", headers=vk_headers())).status_code == 200
    res = await client.post(
        address + "/messages",
        headers=leader,
        json={"text": "Доступно через ВК", "client_message_id": "linked-vk-account"},
    )
    assert res.status_code == 200, res.text
    expected = res.json()["id"]
    assert (await client.get(address + "/messages", headers=vk_headers())).json()["items"][0][
        "id"
    ] == expected
    client.cookies.set(browser_login.COOKIE_NAME, secret)
    assert (await client.get(address + "/messages")).json()["items"][0]["id"] == expected
    assert (
        await client.post(
            address + "/messages",
            headers=vk_headers(),
            json={"text": "Ответ из ВК", "client_message_id": "vk-only-reply"},
        )
    ).json()["author_id"] == user.id
    async with async_session() as s:
        assert (
            await s.scalar(
                select(MessagingDelivery.id).where(
                    MessagingDelivery.user_id == user.id, MessagingDelivery.channel == "telegram"
                )
            )
            is None
        )
        assert await s.scalar(
            select(MessagingDelivery.id).where(
                MessagingDelivery.user_id == user.id, MessagingDelivery.channel == "inapp"
            )
        )
