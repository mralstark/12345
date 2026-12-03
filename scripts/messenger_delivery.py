"""Inspect aggregate notification health or replay one explicitly selected dead delivery."""

import argparse
import asyncio
import json

from sqlalchemy import update

from database.db import async_session
from database.messaging_models import MessagingDelivery
from services.messenger_notifications import metrics
from services.messaging.access import now


async def main(job=None):
    async with async_session() as session:
        if job is not None:
            result = await session.execute(
                update(MessagingDelivery)
                .where(MessagingDelivery.id == job, MessagingDelivery.state == "dead")
                .values(state="pending", lease=None, attempts=0, available_at=now())
            )
            await session.commit()
            print("requeued", result.rowcount)
        print(json.dumps(await metrics(session)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--retry-dead-id", type=int)
    asyncio.run(main(parser.parse_args().retry_dead_id))
