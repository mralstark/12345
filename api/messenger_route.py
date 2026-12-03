"""Bound private JSON before parsing. Validation responses must not echo chat contents."""

from fastapi import HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute


class MessengerRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def route(request: Request):
            if request.method in {"POST", "PUT", "PATCH", "DELETE"} and not self.path.endswith(
                "/attachments"
            ):
                limit = 128 * 1024
                size = request.headers.get("content-length")
                if size and (
                    not size.isascii()
                    or not size.isdecimal()
                    or len(size) > 12
                    or int(size) > limit
                ):
                    raise HTTPException(413, "Слишком большой запрос")
                receive = request.receive
                count = 0

                async def limited_receive():
                    nonlocal count
                    incoming = await receive()
                    count += len(incoming.get("body", b""))
                    if count > limit:
                        raise HTTPException(413, "Слишком большой запрос")
                    return incoming

                request = Request(request.scope, receive=limited_receive)
            try:
                return await handler(request)
            except RequestValidationError:
                raise HTTPException(422, "Проверьте поля и размер запроса") from None

        return route
