"""Notification targets use current ownership and never expose drafts or other tasks."""
from datetime import date
from urllib.parse import parse_qs, urlsplit

import pytest

import config
from api.routers import event_tasks
from database.models import Event, EventTask, EventTaskAssignee, Member, NewsPost, Task
from services import tasks
from tests.conftest import login
from utils.webapp_entry import entry_keyboard


async def test_task_entry_resolves_both_boxes_and_rejects_other_users(client, session, world):
    author, assignee = world['federal'], world['leader_moscow']
    task = Task(from_user_id=author.id, to_user_id=assignee.id, title='Адресное поручение')
    session.add(task)
    await session.commit()
    for user, box in [(author, 'outbox'), (assignee, 'inbox')]:
        login(user)
        response = await client.get(f'/api/tasks/entry/{task.id}')
        assert response.status_code == 200
        assert response.json()['box'] == box
        assert response.json()['item']['title'] == task.title
    login(world['leader_tula'])
    for reference in [str(task.id), 'event-0', '-1', '1e3', '99999999999999999999999']:
        response = await client.get('/api/tasks/entry/' + reference)
        assert response.status_code == 404
        assert 'Адресное поручение' not in response.text


async def test_event_entry_follows_reassignment_and_deletion(client, session, world):
    owner = world['leader_moscow']
    member = Member(full_name='Исполнитель', region_id=world['moscow'].id)
    replacement = Member(full_name='Новый исполнитель', region_id=world['moscow'].id)
    session.add_all([member, replacement])
    await session.flush()
    owner.member_id = member.id
    event = Event(region_id=world['moscow'].id, title='Событие', date=date(2026, 12, 3), description='Встреча')
    session.add(event)
    await session.flush()
    task = EventTask(event_id=event.id, title='Подготовить зал', due_date=event.date)
    session.add(task)
    await session.flush()
    assignment = EventTaskAssignee(task_id=task.id, member_id=member.id)
    session.add(assignment)
    await session.commit()
    login(owner)
    target = f'/api/tasks/entry/event-{task.id}'
    response = await client.get(target)
    assert response.status_code == 200
    assert response.json()['item']['id'] == f'event-{task.id}'
    assignment.member_id = replacement.id
    await session.commit()
    assert (await client.get(target)).status_code == 404
    login(world['superuser'])
    assert (await client.get(target)).status_code == 404
    await session.delete(task)
    await session.commit()
    assert (await client.get(target)).status_code == 404


async def test_linked_news_only_returns_published_content(client, session, world):
    author = world['federal']
    published = NewsPost(author_user_id=author.id, text='Старая опубликованная новость', publication_state='published')
    draft = NewsPost(author_user_id=author.id, text='Секрет черновика', publication_state='draft')
    session.add_all([published, draft])
    await session.commit()
    for user in [author, world['leader_tula']]:
        login(user)
        response = await client.get(f'/api/news/posts/{published.id}?personal=true')
        assert response.status_code == 200
        assert response.json()['items'][0]['text'] == published.text
        denied = await client.get(f'/api/news/posts/{draft.id}')
        assert denied.status_code == 404 and 'Секрет' not in denied.text
    for reference in ['0', '-1', '9007199254740992']:
        assert (await client.get('/api/news/posts/' + reference)).status_code == 404


async def test_task_notification_has_direct_button_and_no_auth_parameters(session, world, monkeypatch):
    sent = []

    async def capture(*args, **kwargs):
        sent.append(kwargs)

    monkeypatch.setattr(config, 'WEBAPP_URL', 'https://cabinet.test')
    monkeypatch.setattr(tasks, 'notify_telegram', capture)
    task = await tasks.create_task(session, world['federal'], world['leader_moscow'].id, 'Подготовить отчёт')
    keyboard = sent[0]['reply_markup']
    url = keyboard.inline_keyboard[0][0].web_app.url
    assert keyboard.inline_keyboard[0][0].text == 'Открыть задачу'
    assert set(parse_qs(urlsplit(url).query)) == {'task', '_r'}
    assert parse_qs(urlsplit(url).query)['task'] == [str(task.id)]


async def test_event_notification_schedule_preserves_record_id(world):
    from fastapi import BackgroundTasks

    queue = BackgroundTasks()
    event = Event(id=80, title='Встреча')
    task = EventTask(id=90, title='Пригласить', due_date=date(2026, 12, 3))
    event_tasks._schedule_assignment_notifications(queue, event, task, 70)
    event_tasks._schedule_completion_notifications(queue, event, task, [70])
    assert queue.tasks[0].args[-1] == 90
    assert queue.tasks[1].args[-1] == 90


async def test_news_notification_points_to_published_post(session, world, monkeypatch):
    from api.routers import news

    sent = []

    async def audience(*args):
        return [1001]

    async def capture(*args, **kwargs):
        sent.append(kwargs)

    post = NewsPost(author_user_id=world['federal'].id, text='Новая встреча', byline='Редакция',
                    byline_kind='bratstvo', publication_state='published')
    session.add(post)
    await session.commit()
    monkeypatch.setattr(news, 'WEBAPP_URL', 'https://cabinet.test')
    monkeypatch.setattr(news, 'notify_telegram', capture)
    monkeypatch.setattr(news, 'news_audience_telegram_ids', audience)
    await news._send_news_notifications(post.id)
    url = sent[0]['reply_markup'].inline_keyboard[0][0].web_app.url
    assert parse_qs(urlsplit(url).query)['post'] == [str(post.id)]


def test_entry_keyboard_is_absent_without_configured_https_entry(monkeypatch):
    monkeypatch.setattr(config, 'WEBAPP_URL', '')
    assert entry_keyboard('Открыть задачу', task=12) is None
