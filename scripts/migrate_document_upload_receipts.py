"""Add durable receipts for keyed document uploads."""

import asyncio

from sqlalchemy import inspect, text

from database.db import engine
from database.models import DocumentUploadReceipt


async def migrate() -> None:
    async with engine.begin() as connection:
        await connection.run_sync(lambda conn: DocumentUploadReceipt.__table__.create(conn, checkfirst=True))
        if not await connection.run_sync(lambda conn: inspect(conn).has_table("documents")):
            return
        columns = await connection.run_sync(lambda conn: {col["name"] for col in inspect(conn).get_columns("documents")})
        if "upload_request_ref" not in columns:
            await connection.execute(text(
                "ALTER TABLE documents ADD COLUMN upload_request_ref VARCHAR(64) "
                "REFERENCES document_upload_receipts(request_ref)"
            ))
        await connection.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS ix_documents_upload_request_ref ON documents(upload_request_ref)"
        ))


if __name__ == "__main__":
    asyncio.run(migrate())
