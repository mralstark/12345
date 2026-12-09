from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from aiogram.types import CallbackQuery, Chat, Message, User as TelegramUser

from database.models import Task
from handlers import tasks


def callback(user, data):
    return CallbackQuery(
        id="synthetic-query",
        chat_instance="synthetic-chat",
        from_user=TelegramUser(id=user.telegram_id, is_bot=False, first_name=user.full_name),
        message=Message(message_id=1, date=datetime.now(timezone.utc),
                        chat=Chat(id=user.telegram_id, type="private")),
        data=data,
    )


@pytest.fixture
def bot_io(monkeypatch):
    edit, answer, notify = AsyncMock(), AsyncMock(), AsyncMock()
    monkeypatch.setattr(Message, "edit_text", edit)
    monkeypatch.setattr(CallbackQuery, "answer", answer)
    monkeypatch.setattr("services.tasks.notify_telegram", notify)
    return edit, answer, notify


def button_data(edit):
    return {
        button.text: button.callback_data
        for row in edit.await_args.kwargs["reply_markup"].inline_keyboard
        for button in row
    }


async def test_bot_assignee_submits_for_review_and_author_can_accept(session, world, bot_io):
    edit, answer, notify = bot_io
    author, assignee = world["coordinator"], world["leader_moscow"]
    task = Task(from_user_id=author.id, to_user_id=assignee.id, title="Учебное поручение")
    session.add(task)
    await session.commit()

    await tasks.task_open(callback(assignee, f"task:open:{task.id}:inbox"))
    actions = button_data(edit)
    review = actions["📤 Отправить на проверку"]
    assert review == f"task:set:{task.id}:review:inbox"
    assert "✅ Выполнена" not in actions
    submitted = callback(assignee, review)
    await tasks.task_set_status(submitted)
    assert submitted.data == review
    await session.refresh(task)
    assert task.status == "review" and task.submitted_at is not None
    assert "На проверке" in edit.await_args.args[0]
    assert notify.await_count == 1

    await tasks.task_open(callback(author, f"task:open:{task.id}:outbox"))
    accept = button_data(edit)["✅ Принять"]
    assert accept == f"task:set:{task.id}:done:outbox"
    await tasks.task_set_status(callback(author, accept))
    await session.refresh(task)
    assert task.status == "done" and task.reviewed_at is not None
    assert notify.await_count == 2
    assert not answer.await_args.kwargs.get("show_alert")

    await tasks.task_set_status(callback(assignee, f"task:set:{task.id}:done:inbox"))
    await session.refresh(task)
    assert task.status == "done" and notify.await_count == 2
    assert answer.await_args.kwargs["show_alert"] is True


async def test_old_bot_done_callback_for_assignee_submits_once(session, world, bot_io):
    edit, answer, notify = bot_io
    author, assignee = world["coordinator"], world["leader_moscow"]
    task = Task(from_user_id=author.id, to_user_id=assignee.id, title="Старая карточка задачи")
    session.add(task)
    await session.commit()
    legacy = f"task:set:{task.id}:done:inbox"

    await tasks.task_set_status(callback(assignee, legacy))
    await tasks.task_set_status(callback(assignee, legacy))
    await session.refresh(task)
    assert task.status == "review" and task.submitted_at is not None
    assert "На проверке" in edit.await_args.args[0]
    assert not answer.await_args.kwargs.get("show_alert")
    assert notify.await_count == 1


async def test_bot_self_assigned_task_still_uses_done(session, world, bot_io):
    edit, answer, notify = bot_io
    owner = world["leader_moscow"]
    task = Task(from_user_id=owner.id, to_user_id=owner.id, title="Старая задача себе")
    session.add(task)
    await session.commit()

    await tasks.task_open(callback(owner, f"task:open:{task.id}:inbox"))
    done = button_data(edit)["✅ Выполнена"]
    assert done == f"task:set:{task.id}:done:inbox"
    await tasks.task_set_status(callback(owner, done))
    await session.refresh(task)
    assert task.status == "done"
    assert not answer.await_args.kwargs.get("show_alert")
    notify.assert_not_awaited()
