"""Новости кабинета: общая лента и публикация.

Публикует руководящий состав; опубликованную ленту читают авторизованные
пользователи. Статьи используют те же подписи, медиа и рассылку.
"""

import logging
from datetime import datetime, timezone
from utils.data_crypto import private_log_ref
from html import escape
from typing import Literal

from aiogram.exceptions import TelegramAPIError
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup, WebAppInfo
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import func, select, text as sql_text
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload, load_only

from utils.private_files import private_file_response

from api.auth import get_current_user, get_db
from config import MAX_UPLOAD_BYTES, STORAGE_DIR, WEBAPP_URL
from utils.webapp_entry import entry_url
from database.db import async_session
from database.models import (
    NEWS_REACTIONS,
    ROLE_FEDERAL,
    ROLE_SUPERUSER,
    Member,
    NewsComment,
    NewsNotification,
    NewsPhoto,
    NewsPost,
    NewsView,
    User,
)
from services.news import (
    BYLINE_BRATSTVO,
    BYLINE_LOGOS,
    BYLINE_OTDELENIE,
    BYLINE_PERSONAL,
    COMMENTS_CLOSED_HINT,
    COMMENTS_OPEN,
    PHOTO_LIMIT,
    add_comment,
    attach_photos,
    avatar_url_for_member,
    avatar_url_for_user,
    byline_for,
    byline_kind_for,
    can_delete_comment,
    can_delete_post,
    can_post_news,
    can_post_officially,
    can_see_post,
    create_news,
    publication_identity,
    delete_comment,
    delete_news,
    mark_viewed,
    matching_album_size,
    news_audience_telegram_ids,
    news_feed,
    photo_token_valid,
    photo_url,
    reactions_for,
    reactions_for_posts,
    short_name,
    toggle_reaction,
)
from services.articles import cover_photo_id, article_link
from services.news_search import normalize, search_news
from utils.access import AccessDenied
from utils.notify import get_notifier_bot, notify_telegram
from utils.tz import iso_utc

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/news", tags=["news"])


class CommentIn(BaseModel):
    text: str = Field(min_length=1, max_length=2000)



@router.get("")
async def list_news(
    # Из какого кабинета смотрят ленту. В личном человек — такой же читатель,
    # как все: крестик стоит только на своём (services/news.py::can_delete_post).
    personal: bool = False,
    before_time: datetime | None = None,
    before_id: int | None = Query(default=None, gt=0),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    if (before_time is None) != (before_id is None):
        raise HTTPException(422, "Передайте оба значения границы страницы")
    if before_time and before_time.tzinfo:
        before_time = before_time.astimezone(timezone.utc).replace(tzinfo=None)
    posts = await news_feed(session, user, limit=51, before=(before_time, before_id) if before_id else None)
    result = await _feed_response(session, user, posts[:50], personal=personal, acknowledge=before_id is None)
    result["has_more"] = len(posts) > 50
    return result


@router.get("/search")
async def search_publications(
    request: Request,
    query: str = Query(default="", max_length=128),
    kind: Literal["all", "articles"] = "all",
    offset: int = Query(default=0, ge=0, le=100000),
    limit: int = Query(default=20, ge=1, le=20),
    personal: bool = False,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    matches, has_more = await search_news(
        session, query=query, kind=kind, offset=offset, limit=limit, disconnected=request.is_disconnected,
    )
    excerpts = dict(matches)
    posts = list((await session.execute(
        select(NewsPost).where(NewsPost.id.in_(excerpts), NewsPost.publication_state == "published")
        .order_by(NewsPost.created_at.desc(), NewsPost.id.desc())
    )).scalars()) if matches else []
    result = await _feed_response(session, user, posts, personal=personal, acknowledge=False)
    terms = normalize(query).split()
    for item in result["items"]:
        if item["content_kind"] == "article":
            # The summary is truncated to three lines in the article card.
            preview = " ".join((item["article_title"] or "", item["byline"] or ""))
        else:
            # A long post is clamped by line count on the client. A match
            # even near the start can be below the fold on a narrow phone.
            body = item["text"] or ""
            preview = body if len(body) <= 400 else ""
        visible_text = normalize(preview)
        item["search_excerpt"] = excerpts[item["id"]] if any(term not in visible_text for term in terms) else ""
    result.update(has_more=has_more, next_offset=offset + len(matches) if has_more else None)
    return result


async def _feed_response(session, user, posts, *, personal=False, acknowledge=True):
    items = []
    post_ids = [post.id for post in posts]
    authors, photos_by_post, view_counts = {}, {}, {}
    author_ids = {post.author_user_id for post in posts}
    if user.member_id is not None:
        author_ids.add(user.id)  # The composer also shows the reader's avatar.
    if author_ids:
        # Fetch avatars with the authors. Only the role and scope columns
        # used by can_delete_post are needed alongside the display fields.
        statement = select(User).where(User.id.in_(author_ids)).options(
            load_only(User.id, User.full_name, User.member_id, User.role,
                      User.is_superuser, User.is_federal, User.is_coordinator),
            joinedload(User.member).load_only(Member.id, Member.region_id, Member.cell_id,
                                             Member.avatar_path, Member.avatar_outfit),
        )
        authors = {author.id: author for author in await session.scalars(statement)}
    if post_ids:
        photos = await session.execute(
            select(NewsPhoto.post_id, NewsPhoto.id, NewsPhoto.description)
            .where(NewsPhoto.post_id.in_(post_ids))
            .order_by(NewsPhoto.post_id, NewsPhoto.sort_order, NewsPhoto.id)
        )
        for post_id, photo_id, description in photos:
            photos_by_post.setdefault(post_id, []).append(
                {"id": photo_id, "url": photo_url(photo_id), "description": description or ""}
            )
        view_counts = dict((await session.execute(
            select(NewsView.post_id, func.count(NewsView.id))
            .where(NewsView.post_id.in_(post_ids)).group_by(NewsView.post_id)
        )).all())
    reactions = await reactions_for_posts(session, post_ids, user)
    avatars, moderation = {}, {}
    for post in posts:
        author_id = post.author_user_id
        author = authors.get(author_id)
        if post.byline_kind == BYLINE_PERSONAL and author_id not in avatars:
            avatars[author_id] = avatar_url_for_member(author.member if author else None)
        if author_id not in moderation:
            moderation[author_id] = await can_delete_post(session, user, post, personal=personal)
        comments = []
        if COMMENTS_OPEN:
            newest_comments = (
                await session.execute(
                    select(NewsComment)
                    .where(NewsComment.post_id == post.id)
                    .order_by(NewsComment.created_at.desc(), NewsComment.id.desc())
                    .limit(100)
                )
            ).scalars().all()
            comments = list(reversed(newest_comments))

        comment_items = []
        for comment in comments:
            comment_author = await session.get(User, comment.author_user_id)
            comment_items.append(
                {
                    "id": comment.id,
                    "text": comment.text,
                    "author_user_id": comment.author_user_id,
                    "author_name": short_name(comment_author.full_name) if comment_author is not None else None,
                    "avatar": await avatar_url_for_user(session, comment_author),
                    "created_at": iso_utc(comment.created_at),
                    "can_delete": await can_delete_comment(session, user, comment, personal=personal),
                }
            )

        items.append(
            {
                "id": post.id,
                "text": post.text,
                "content_kind": post.content_kind,
                "article_title": post.article_title,
                "article_summary": post.article_summary,
                "cover_photo_id": cover_photo_id(post),
                "author_user_id": post.author_user_id,
                "author_name": short_name(author.full_name) if author is not None else None,
                "byline": post.byline or (short_name(author.full_name) if author is not None else ""),
                # У поста от Братства или отделения за подписью нет человека:
                # аватар — логотип, и профиль по нему не открывается.
                "byline_kind": post.byline_kind,
                "avatar": (
                    BYLINE_LOGOS.get(post.byline_kind)
                    if post.byline_kind != BYLINE_PERSONAL
                    else avatars[author_id]
                ),
                "profile_open": post.byline_kind == BYLINE_PERSONAL,
                "created_at": iso_utc(post.created_at),
                "can_delete": moderation[author_id],
                "photos": photos_by_post.get(post.id, []),
                # Комментарии закрыты (services/news.py::COMMENTS_OPEN) —
                # ни новых, ни старых лента не показывает.
                "comments": comment_items if COMMENTS_OPEN else [],
                "reactions": reactions.get(post.id, []),
                "views": view_counts.get(post.id, 0),
            }
        )
    # Свой аватар и имя — для строки «Что нового?» над лентой.
    return {
        "items": items,
        "seen_cursor": max((post.id for post in posts), default=0) if acknowledge else 0,
        # Из личного кабинета не пишет никто, кем бы ни был: лента — голос
        # организации, а личный кабинет — место, где человек читатель.
        # Кнопку прячем здесь, отказ на сам запрос — в publish ниже.
        "can_post": can_post_news(user) and not personal,
        "reaction_set": list(NEWS_REACTIONS),
        "me_avatar": avatar_url_for_member(authors[user.id].member) if user.id in authors else None,
        "me_name": short_name(user.full_name),
    }


@router.get("/byline")
async def my_byline(
    official: bool = False,
    region_id: int | None = None,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Подсказка для формы: как подпишется пост и кого потревожит уведомление.

    Кабинет, из которого пишут, решает — своим именем или от отделения
    (services/news.py::byline_for). Про уведомление форма раньше молчала, и
    человек не знал, что официальный пост разойдётся всем в бот.
    """
    # Personal preview remains available to ordinary accounts; publishing does not.
    if region_id is not None or can_post_news(user):
        label, kind = await publication_identity(session, user, official, region_id)
    else:
        label, kind = await byline_for(session, user, official), byline_kind_for(user, official)
    audience = {
        BYLINE_BRATSTVO: "Уведомление придёт всем",
        BYLINE_OTDELENIE: "Уведомление придёт вашему отделению",
    # У своего поста подписи нет: он никого не тревожит, и говорить об этом
    # незачем — строка сообщала бы об отсутствии события.
    }.get(kind)
    return {
        "byline": label,
        "byline_kind": kind,
        "avatar": BYLINE_LOGOS.get(kind) or await avatar_url_for_user(session, user),
        "audience": audience,
        "can_official": can_post_officially(user),
        "photo_limit": PHOTO_LIMIT,
        "photo_max_bytes": MAX_UPLOAD_BYTES,
    }



# Сколько текста поста уносить в уведомление. Целиком незачем: уведомление —
# приглашение открыть кабинет, а не замена ленте (и длинный пост всё равно
# упёрся бы в предел длины сообщения Telegram).
NOTIFICATION_TEXT_LIMIT = 350

# Знак Братства в уведомлении от Братства — кастомный эмодзи из набора
# academists. В Mini App такой по идентификатору не нарисовать, а в сообщении
# бота можно: Telegram подставит его сам.
BRATSTVO_EMOJI_ID = "5208770610980724566"


async def _send_news_notifications(post_id: int) -> None:
    """Фоновая задача: не задерживает ответ автору и может позволить себе
    терпеливые ретраи (разовый сбой DNS на сервере при обращении к
    api.telegram.org бывает длиннее пары секунд). Открывает свою сессию —
    сессия запроса к этому моменту уже закрыта.

    Адресатов считаем здесь, а не передаём списком: между публикацией и
    рассылкой список короткий, а тащить сотни id через границу задачи незачем.
    """
    async with async_session() as session:
        post = await session.get(NewsPost, post_id)
        if post is None or post.publication_state != "published":
            return
        telegram_ids = await news_audience_telegram_ids(session, post)
        byline, text, kind = post.byline, post.text, post.byline_kind

    if not telegram_ids:
        return

    body = text.strip()
    if len(body) > NOTIFICATION_TEXT_LIMIT:
        body = body[:NOTIFICATION_TEXT_LIMIT].rstrip() + "…"
    # Текст пишет человек, а уходит он с parse_mode="HTML" — без экранирования
    # любая угловая скобка в посте сломала бы отправку всем адресатам сразу.
    head = escape(byline)
    plain = f"📣 <b>{head}</b>\n\n{escape(body)}"

    # У Братства — свой знак вместо рупора. Кастомный эмодзи разрешён не
    # каждому боту, поэтому обычный вариант идёт запасным: отказ по
    # содержимому не должен оставить людей вовсе без уведомления.
    if kind == BYLINE_BRATSTVO:
        mark = f'<tg-emoji emoji-id="{BRATSTVO_EMOJI_ID}">📣</tg-emoji>'
        message = f"{mark} <b>{head}</b>\n\n{escape(body)}"
    else:
        message = plain

    keyboard = None
    if WEBAPP_URL:
        keyboard = InlineKeyboardMarkup(
            inline_keyboard=[[InlineKeyboardButton(text="Читать статью" if post.content_kind == "article" else "🏛 Открыть в кабинете",
                web_app=WebAppInfo(url=article_link(post.id) if post.content_kind == "article" else entry_url(WEBAPP_URL, post=post.id)))]]
        )

    # Запоминаем, какое сообщение у кого получилось: без этого удалённая
    # новость продолжала бы висеть в боте — Telegram не знает наших постов,
    # ему нужен номер сообщения в конкретной переписке.
    receipts = []
    for telegram_id in telegram_ids:
        sent = await notify_telegram(
            telegram_id, message, reply_markup=keyboard,
            retries=4, retry_delay=5, fallback_text=plain,
        )
        if sent is not None:
            receipts.append(NewsNotification(post_id=post_id, chat_id=sent.chat.id, message_id=sent.message_id))

    if receipts:
        async with async_session() as session:
            session.add_all(receipts)
            await session.commit()


@router.post("")
async def publish(
    background_tasks: BackgroundTasks,
    text: str = Form(..., min_length=1, max_length=4000),
    title: str = Form(default="", max_length=256),
    descriptions: list[str] = Form(default=[]),
    official: bool = Form(default=False),
    region_id: int | None = Form(default=None),
    # Из какого кабинета пишут. Из личного — ни от кого не принимаем: см.
    # can_post в list_news выше. Приходит частью той же формы, что текст и
    # фотографии, — запрос multipart, и query-параметр тут был бы вразнобой.
    personal: bool = Form(default=False),
    files: list[UploadFile] = File(default=[]),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Текст и фотографии приходят одним multipart-запросом: иначе при сбое
    на втором шаге осталась бы новость без картинок, которые автор приложил."""
    # Считаем фотографии до того, как новость появится в ленте: attach_photos
    # проверяет то же самое, но там пост уже записан, и отказ оставил бы его
    # висеть без картинок.
    if personal:
        raise AccessDenied("В ленту пишут из кабинета управления")

    if len([f for f in (files or []) if f is not None]) > PHOTO_LIMIT:
        raise ValueError(f"К одной новости можно приложить не больше {PHOTO_LIMIT} фотографий")

    if descriptions and (len(descriptions) != len(files) or any(len(d) > 500 for d in descriptions)):
        raise ValueError("Для каждого изображения допустимо одно описание до 500 знаков")
    descriptions = [d.strip() for d in descriptions]
    # Serialize the recent-post check and its album commit, including old clients
    # that reopen the form without a request key.
    if session.get_bind().dialect.name == "sqlite":
        try:
            await session.execute(sql_text("BEGIN IMMEDIATE"))
        except OperationalError:
            await session.rollback()
            raise HTTPException(503, "Публикация ещё сохраняется. Повторите попытку") from None
    else:
        await session.execute(select(User.id).where(User.id == user.id).with_for_update())
    post = await create_news(session, user, text, official=official, region_id=region_id, commit=False,
                             title=title, descriptions=descriptions)
    if getattr(post, "duplicate", False):
        photos = await matching_album_size(session, post, files, descriptions)
        if photos is None:
            raise HTTPException(409, "Новость с этим текстом уже опубликована с другим альбомом. Проверьте ленту. "
                                "Если это отдельная новость, попробуйте снова через две минуты.")
        return {"id": post.id, "byline": post.byline, "photos": photos}
    photos = await attach_photos(session, post, files, commit=False, descriptions=descriptions)
    await session.commit()
    # Уведомление ставим в очередь после того, как фотографии легли на диск:
    # человек нажмёт кнопку в уведомлении и увидит пост целиком, а не текст
    # без картинок.
    background_tasks.add_task(_send_news_notifications, post.id)
    # Спорные слова пост не задерживают: он выходит, а руководство узнаёт, что
    # он вышел. Решать, нормально это или нет, — человеку, машина контекста не
    # понимает.
    flagged = getattr(post, "flagged_words", None)
    if flagged:
        background_tasks.add_task(
            _warn_leadership, post.id, post.byline, short_name(user.full_name), list(flagged)
        )
    return {"id": post.id, "byline": post.byline, "photos": photos}


@router.get("/photos/{photo_id}/url")
async def refresh_photo_url(
    photo_id: int,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    item = await session.get(NewsPhoto, photo_id)
    post = await session.get(NewsPost, item.post_id) if item else None
    if post is None:
        raise HTTPException(404, "Фотография не найдена")
    if not await can_see_post(session, user, post):
        raise AccessDenied("Нет доступа к фотографии")
    return {"url": photo_url(photo_id)}


@router.get("/photos/{photo_id}")
async def photo(
    photo_id: int,
    t: str = "",
    session: AsyncSession = Depends(get_db),
) -> Response:
    """Отдаём по подписи из ссылки, а не по заголовку авторизации: запрос
    делает тег <img>, и заголовок из api() к нему не прикрепляется (см.
    services/news.py::photo_token). Право на просмотр проверено раньше — в
    момент, когда лента выдала подписанную ссылку."""
    if not photo_token_valid(photo_id, t):
        raise AccessDenied("Ссылка на фотографию недействительна или устарела")

    item = await session.get(NewsPhoto, photo_id)
    if item is None:
        raise HTTPException(404, "Фотография не найдена")

    path = (STORAGE_DIR / item.stored_path).resolve()
    if not path.is_file() or STORAGE_DIR.resolve() not in path.parents:
        raise HTTPException(404, "Файл не найден")
    return await private_file_response(
        path,
        media_type=item.content_type or "image/jpeg",
        filename=item.original_name,
    )


@router.get("/posts/{post_id}")
async def linked_post(
    post_id: int,
    personal: bool = False,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    post = await session.get(NewsPost, post_id) if 0 < post_id <= 9_007_199_254_740_991 else None
    if post is None or post.publication_state != "published" or not await can_see_post(session, user, post):
        raise HTTPException(404, "Публикация недоступна")
    return await _feed_response(session, user, [post], personal=personal, acknowledge=False)


@router.post("/{post_id}/comments")
async def comment(
    post_id: int,
    payload: CommentIn,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    if not COMMENTS_OPEN:
        raise AccessDenied(COMMENTS_CLOSED_HINT)
    created = await add_comment(session, user, post_id, payload.text)
    return {"id": created.id}


@router.delete("/comments/{comment_id}")
async def remove_comment(
    comment_id: int,
    personal: bool = False,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await delete_comment(session, user, comment_id, personal=personal)
    return {"ok": True}


class ReactionIn(BaseModel):
    emoji: str = Field(min_length=1, max_length=8)


class ViewsIn(BaseModel):
    post_ids: list[int] = Field(default_factory=list, max_length=200)


@router.post("/{post_id}/reactions")
async def react(
    post_id: int,
    payload: ReactionIn,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    await toggle_reaction(session, user, post_id, payload.emoji)
    return {"reactions": await reactions_for(session, post_id, user)}


@router.post("/views")
async def views(
    payload: ViewsIn,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Лента сообщает, какие посты доехали до экрана — считаем уникальных
    читателей. Пачкой, чтобы не бить по одному запросу на каждый пост."""
    await mark_viewed(session, user, payload.post_ids)
    return {"ok": True}


async def _warn_leadership(post_id: int, byline: str, author: str, words: list) -> None:
    """Сообщает руководству, что вышел пост со спорными словами.

    Не блокировка и не жалоба — просто «посмотрите». Братство академическое, и
    такой пост чаще всего окажется про историю; но узнать о нём руководство
    должно не от прочитавших.
    """
    async with async_session() as session:
        recipients = (
            await session.execute(
                select(User.telegram_id).where(
                    User.role.in_((ROLE_SUPERUSER, ROLE_FEDERAL)),
                    User.is_active.is_(True),
                    User.telegram_id.is_not(None),
                )
            )
        ).scalars().all()

    if not recipients:
        return

    text = (
        "⚠️ <b>Вышел пост со словами, требующими внимания</b>\n\n"
        f"Автор: {escape(author)}\n"
        f"Подпись: {escape(byline)}\n"
        f"Насторожило: {escape(', '.join(words))}\n\n"
        "Пост опубликован — это не блокировка, а повод посмотреть."
    )
    keyboard = None
    if WEBAPP_URL:
        keyboard = InlineKeyboardMarkup(
            inline_keyboard=[[InlineKeyboardButton(text="🏛 Открыть кабинет", web_app=WebAppInfo(url=entry_url(WEBAPP_URL)))]]
        )
    for telegram_id in recipients:
        await notify_telegram(telegram_id, text, reply_markup=keyboard, retries=4, retry_delay=5)


async def _mark_notifications_deleted(byline: str, messages: list) -> None:
    """Переписывает уже отправленные уведомления, когда новость удалили.

    Именно переписывает, а не удаляет: стереть своё сообщение Telegram
    разрешает боту только в первые 48 часов, а переписать — когда угодно.
    Одно правило на все случаи вместо двух, зависящих от того, сколько прошло
    времени. И честнее: новость уже прочитали, пометка говорит правду —
    было и убрали, — тогда как молча исчезнувшее сообщение сбивает с толку.

    Кнопку убираем: открывать в кабинете больше нечего.
    """
    if not messages:
        return
    bot = get_notifier_bot()
    if bot is None:
        return

    text = f"📣 <b>{escape(byline)}</b>\n\n<i>Новость удалена</i>"
    for chat_id, message_id in messages:
        try:
            await bot.edit_message_text(
                text=text, chat_id=chat_id, message_id=message_id,
                parse_mode="HTML", reply_markup=None,
            )
        except TelegramAPIError as exc:
            # Человек мог сам удалить сообщение или заблокировать бота —
            # это не повод считать удаление новости неудавшимся.
            logger.warning("Не удалось пометить уведомление %s/%s: %s", private_log_ref(chat_id), message_id, type(exc).__name__)


@router.delete("/{post_id}")
async def remove(
    post_id: int,
    background_tasks: BackgroundTasks,
    personal: bool = False,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    trace = await delete_news(session, user, post_id, personal=personal)
    # В фоне: обращений к Telegram столько же, сколько было получателей, и
    # ждать их автору незачем.
    background_tasks.add_task(_mark_notifications_deleted, trace["byline"], trace["messages"])
    return {"ok": True}
