"""Global catalogue reads and concurrency-safe creation shared by both forms."""
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from database.models import University
from utils.university_names import university_key, university_name


async def suggestions(session: AsyncSession, query: str, *, region_id: int | None = None) -> list[University]:
    stmt = select(University).where(University.is_active.is_(True))
    if region_id is not None:
        stmt = stmt.where(University.region_id == region_id)
    key = university_key(query)
    if key:
        stmt = stmt.where(University.name_key.contains(key, autoescape=True))
        stmt = stmt.order_by((University.name_key == key).desc())
    stmt = stmt.order_by(University.name_key, University.id).limit(20)
    return list(await session.scalars(stmt))


async def find_or_add(session: AsyncSession, raw: str, region_id: int | None) -> University:
    """The caller controls permissions, archive policy and transaction scope."""
    name = university_name(raw)
    key = university_key(name)
    lookup = select(University).where(University.name_key == key)
    row = await session.scalar(lookup.with_for_update())
    if row is not None:
        return row
    insert = sqlite_insert if session.get_bind().dialect.name == "sqlite" else pg_insert
    await session.execute(
        insert(University).values(name=name, name_key=key, region_id=region_id)
        .on_conflict_do_nothing()
    )
    row = await session.scalar(lookup.with_for_update())
    if row is None:
        raise ValueError("Название вуза совпадает с существующей записью. Обновите справочник.")
    return row
