"""Финансы региона: категории, ключевые слова, операции (ТЗ §7)."""

import hashlib
import hmac
import json
from datetime import date

from fastapi import HTTPException
from sqlalchemy import func, select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from database.defaults import DEFAULT_CATEGORIES
from database.models import Category, FinanceTransactionRequest, Keyword, Transaction
from utils.data_crypto import keyring
from utils.parser import normalize_keyword
from utils.tz import today


async def reserve_financial_write(session: AsyncSession) -> None:
    """Reserve SQLite's writer before a read/modify/write sequence; Postgres uses row locks."""
    if session.get_bind().dialect.name == "sqlite":
        try:
            await session.execute(text("BEGIN IMMEDIATE"))
        except OperationalError:
            await session.rollback()
            raise HTTPException(409, "Реестр занят. Повторите запрос через несколько секунд") from None


async def ensure_default_categories(session: AsyncSession, region_id: int) -> None:
    """Наполняет справочник категорий региона при первом обращении.
    Дальше руководитель правит его сам — повторно ничего не досоздаётся."""
    existing = await session.execute(select(func.count(Category.id)).where(Category.region_id == region_id))
    if (existing.scalar() or 0) > 0:
        return

    for name, type_, emoji, words in DEFAULT_CATEGORIES:
        category = Category(region_id=region_id, name=name, type=type_, emoji=emoji)
        session.add(category)
        await session.flush()
        for word in words:
            session.add(Keyword(category_id=category.id, word=normalize_keyword(word)))
    await session.commit()


async def find_category_by_hint(session: AsyncSession, region_id: int, hint: str) -> Category | None:
    """Ищет категорию по подсказке из быстрого ввода: сперва точное совпадение
    с ключевым словом, затем по названию категории, затем по вхождению."""
    normalized = normalize_keyword(hint)
    if not normalized:
        return None

    result = await session.execute(
        select(Category)
        .join(Keyword, Keyword.category_id == Category.id)
        .where(Category.region_id == region_id, Keyword.word == normalized)
        .limit(1)
    )
    category = result.scalar_one_or_none()
    if category:
        return category

    # Сверку с названием категории делаем в Python: lower() в SQLite не знает кириллицы.
    result = await session.execute(select(Category).where(Category.region_id == region_id))
    categories = list(result.scalars().all())
    for candidate in categories:
        if candidate.name.lower() == normalized:
            return candidate

    # Поиск по вхождению: «аренда зала для форума» → ключевое слово «аренда зала».
    # Считаем в Python, а не в SQL — ключевых слов у региона десятки, зато не нужно
    # разбираться, чем instr() в SQLite отличается от strpos() в Postgres.
    result = await session.execute(
        select(Keyword.word, Category)
        .join(Category, Category.id == Keyword.category_id)
        .where(Category.region_id == region_id)
    )
    best: tuple[int, Category] | None = None
    for word, category in result.all():
        if word and word in normalized and (best is None or len(word) > best[0]):
            best = (len(word), category)
    return best[1] if best else None


async def create_transaction(
    session: AsyncSession,
    region_id: int,
    amount_kopecks: int,
    tx_type: str,
    category_id: int | None = None,
    event_id: int | None = None,
    cell_id: int | None = None,
    author_id: int | None = None,
    tx_date: date | None = None,
    comment: str | None = None,
    request_key: str | None = None,
) -> Transaction:
    if amount_kopecks <= 0:
        raise ValueError("Сумма должна быть положительной")
    if tx_type not in ("income", "expense"):
        raise ValueError("Тип операции — income или expense")

    comment = (comment or "").strip()[:255] or None
    request_ref = None
    if request_key is not None:
        if author_id is None:
            raise ValueError("Для повторяемой операции нужен автор")
        request_ref = hashlib.sha256(f"{author_id}:{request_key}".encode()).hexdigest()
        # Bind to the submitted date (including its omission), even across midnight.
        values = [request_ref, region_id, amount_kopecks, tx_type, category_id, event_id, cell_id,
                  tx_date.isoformat() if tx_date else None, comment]
        replay = await _reserve_request(session, request_ref, values)
        if replay is not None:
            if replay.region_id != region_id or replay.cell_id != cell_id:
                raise HTTPException(409, "Область операции изменилась. Проверьте журнал")
            return replay

    transaction = Transaction(
        request_ref=request_ref,
        region_id=region_id,
        amount=amount_kopecks,
        type=tx_type,
        category_id=category_id,
        event_id=event_id,
        cell_id=cell_id,
        author_id=author_id,
        date=tx_date or today(),
        comment=comment,
    )
    session.add(transaction)
    await session.commit()
    await session.refresh(transaction)
    return transaction


async def _reserve_request(session, request_ref: str, values: list) -> Transaction | None:
    # A keyed digest preserves payload-conflict checks after edits and deletion
    # without copying the comment into an index, a response cache or another row.
    active, keys = keyring()
    message = json.dumps(
        values, separators=(",", ":"), ensure_ascii=False,
    ).encode()

    def signature(key_id):
        signing_key = hmac.digest(keys[key_id], b"finance.transaction.request.v1", "sha256")
        return key_id + ":" + hmac.new(signing_key, message, hashlib.sha256).hexdigest()

    insert = sqlite_insert if session.get_bind().dialect.name == "sqlite" else pg_insert
    claim = (insert(FinanceTransactionRequest).values(request_ref=request_ref, signature=signature(active))
             .on_conflict_do_nothing(index_elements=["request_ref"])
             .returning(FinanceTransactionRequest.request_ref))
    if (await session.execute(claim)).scalar_one_or_none() is not None:
        # Both this insert and the journal row are committed by the caller.
        return None

    receipt = await session.get(FinanceTransactionRequest, request_ref)
    key_id = receipt.signature.partition(":")[0]
    if key_id not in keys or not hmac.compare_digest(receipt.signature, signature(key_id)):
        raise HTTPException(409, "Этот запрос уже использован. Проверьте журнал операций")
    transaction = await session.scalar(select(Transaction).where(Transaction.request_ref == request_ref))
    if transaction is None:
        raise HTTPException(410, "Ранее записанная операция удалена")
    return transaction


async def region_categories(session: AsyncSession, region_id: int, type_: str | None = None) -> list[Category]:
    stmt = select(Category).where(Category.region_id == region_id)
    if type_:
        stmt = stmt.where(Category.type == type_)
    result = await session.execute(stmt.order_by(Category.type, Category.name))
    return list(result.scalars().all())
