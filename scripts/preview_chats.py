"""Synthetic conversations for the loopback audit server."""

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from api.auth import get_current_user
from database.models import User

THREADS = (
    ("region", "Московское отделение", "Групповой чат", "copper", (
        ("Мария", "Собираемся в субботу в библиотеке. Встреча начнётся в 12:00.", False),
        ("Илья", "Возьму распечатки. Кто сможет прийти чуть раньше?", False),
        ("", "Смогу к 11:45, помогу подготовить зал.", True),
        ("Мария", "Отлично, тогда встречаемся у входа.", False),
    )),
    ("anna", "Анна Тестова", "Личный чат", "berry", (
        ("Анна", "Привет! Ты уже выбрал вопросы к встрече?", False),
        ("", "Да, предлагаю начать с обсуждения первой главы.", True),
        ("Анна", "Хорошо. Добавлю этот вопрос в повестку.", False),
    )),
    ("academy", "Книжный клуб", "Групповой чат", "olive", (
        ("Алексей", "Подборка на декабрь уже в библиотеке Академии.", False),
        ("Елена", "Спасибо! Начну с коротких рассказов.", False),
    )),
)


class PreviewMessage(BaseModel):
    text: str = Field(min_length=1, max_length=2000)


def register_preview_chats(app) -> None:
    router = APIRouter(prefix="/api/chats")
    sent: dict[tuple[int, str], list[dict]] = {}
    seen: set[tuple[int, str]] = set()

    def history(user_id: int, thread_id: str) -> list[dict]:
        for key, _, _, _, messages in THREADS:
            if key == thread_id:
                seeded = [
                    {"id": index + 1, "author": author, "text": text, "own": own, "time": f"10:{10 + index * 3:02}"}
                    for index, (author, text, own) in enumerate(messages)
                ]
                return seeded + sent.get((user_id, thread_id), [])
        raise HTTPException(404, "Чат недоступен")

    @router.get("")
    async def threads(user: User = Depends(get_current_user)):
        return [
            {"id": key, "title": title, "kind": kind, "color": color, "last": history(user.id, key)[-1],
             "unread": key == "region" and (user.id, key) not in seen}
            for key, title, kind, color, _ in THREADS
        ]

    @router.get("/{thread_id}/messages")
    async def messages(thread_id: str, user: User = Depends(get_current_user)):
        return history(user.id, thread_id)

    @router.post("/{thread_id}/read", status_code=204)
    async def mark_read(thread_id: str, user: User = Depends(get_current_user)):
        history(user.id, thread_id)
        seen.add((user.id, thread_id))

    @router.post("/{thread_id}/messages", status_code=201)
    async def send(thread_id: str, payload: PreviewMessage, user: User = Depends(get_current_user)):
        messages = history(user.id, thread_id)
        text = payload.text.strip()
        if not text:
            raise HTTPException(422, "Введите сообщение")
        message = {"id": messages[-1]["id"] + 1, "author": "", "text": text,
                   "own": True, "time": "", "sent_at": datetime.now(timezone.utc).isoformat()}
        sent.setdefault((user.id, thread_id), []).append(message)
        return message

    app.include_router(router)
    app.state.chat_preview = True
