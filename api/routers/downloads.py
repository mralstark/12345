"""Prepare finance exports and documents for the same native download flow."""
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from api.auth import get_current_user, get_db
from api.routers.documents import authorized_document
from api.routers.finance import export_csv
from database.models import Document, User
from services.report_downloads import decode_ticket, generation_slot, save_export
from services.academy_materials import authorized_book
from utils.access import actor_cell

router = APIRouter(prefix="/downloads", tags=["downloads"])


class DownloadIn(BaseModel):
    kind: Literal["finance", "document", "academy_book", "cells"]
    mode: Literal["list", "members", "finance", "all"] = "list"
    cell_id: int | None = Field(default=None, gt=0)
    book_id: int | None = Field(default=None, gt=0, le=2**63-1)
    region_id: int | None = None
    document_id: int | None = None
    period: str = Field(default="year", max_length=16)
    offset: int = Field(default=0, ge=-1200, le=1200)


@router.post("/prepare")
async def prepare(
    payload: DownloadIn,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db),
) -> dict:
    async with generation_slot("Файлы уже формируются. Попробуйте немного позже") as render:
        scope = None
        if payload.kind == "cells":
            from services.cell_exports import prepare_cells
            content, scope = await prepare_cells(session, user, payload.region_id, payload.mode, payload.cell_id,
                                                 render=render)
            suffix, filename, region_id = "xlsx", "cells_" + payload.mode + ".xlsx", scope[0]
        elif payload.kind == "finance":
            if payload.region_id is None:
                raise HTTPException(422, "Укажите регион")
            response = await export_csv(payload.region_id, payload.period, payload.offset, user, session)
            content, suffix, filename = response.body, "csv", f"finance_{payload.region_id}.csv"
            region_id = payload.region_id
        elif payload.kind == "academy_book":
            if payload.book_id is None:
                raise HTTPException(422, "Укажите книгу")
            book, path = await authorized_book(session, payload.book_id)
            content, suffix, filename, region_id = b"", "pdf", book.original_name, 0
        else:
            if payload.document_id is None:
                raise HTTPException(422, "Укажите документ")
            document, path = await authorized_document(payload.document_id, user, session)
            region_id = document.region_id
            suffix = path.suffix.lower().lstrip(".")
            if suffix not in {"pdf", "xlsx", "docx", "pptx", "txt", "csv"}:
                raise HTTPException(400, "Формат документа не поддерживается")
            filename = document.original_name
            # The document is already stored privately. Cache only a zero-byte
            # capability marker; do not copy large documents into RAM/disk.
            content = b""
        cell = await actor_cell(session, user)
        ticket = await save_export(content, user.id, region_id, suffix, filename,
                                   kind=payload.kind, cell_id=cell.id if cell else None,
                                   document_id=payload.document_id if payload.kind == "document" else None,
                                   book_id=book.id if payload.kind == "academy_book" else None,
                                   region_ids=scope,
                                   book_revision=book.source_sha256 if payload.kind == "academy_book" else None,
                                   run_worker=render)
    return {"url": f"/api/reports/files/{decode_ticket(ticket)['file']}?t={ticket}",
            "filename": filename, "expires_in": 600}
