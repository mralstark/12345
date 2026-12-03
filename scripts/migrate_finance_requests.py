"""Add durable creation receipts without rewriting existing financial records."""

import asyncio

from sqlalchemy import inspect, text

from database.db import engine


async def migrate() -> None:
    async with engine.begin() as connection:
        await connection.execute(text(
            "CREATE TABLE IF NOT EXISTS finance_transaction_requests ("
            "request_ref VARCHAR(64) PRIMARY KEY NOT NULL, signature VARCHAR(97) NOT NULL)"
        ))
        columns = await connection.run_sync(lambda c: {v["name"] for v in inspect(c).get_columns("transactions")})
        if "request_ref" not in columns:
            await connection.execute(text(
                "ALTER TABLE transactions ADD COLUMN request_ref VARCHAR(64) "
                "REFERENCES finance_transaction_requests(request_ref)"
            ))
        await connection.execute(text(
            "CREATE UNIQUE INDEX IF NOT EXISTS ix_transactions_request_ref ON transactions(request_ref)"
        ))


if __name__ == "__main__":
    asyncio.run(migrate())
