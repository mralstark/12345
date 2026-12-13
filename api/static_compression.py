"""Compress public interface assets without compressing private API responses."""
import re

from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipMiddleware


MIN_SIZE = 1024


def accepts_gzip(scope):
    """An explicit gzip preference takes precedence over a wildcard."""
    wildcard = False
    for header in Headers(scope=scope).getlist("accept-encoding"):
        for item in header.lower().split(","):
            coding, _, params = item.strip().partition(";")
            if coding.strip() not in ("gzip", "*"):
                continue
            quality = params.strip().removeprefix("q=").strip() if params else "1"
            enabled = bool(re.fullmatch(r"0(?:\.\d{0,3})?|1(?:\.0{0,3})?", quality)) and float(quality) > 0
            if coding.strip() == "gzip":
                return enabled
            wildcard = enabled
    return wildcard


class PublicAssetCompression:
    def __init__(self, app):
        self.app = app
        self.compressed = GZipMiddleware(app, minimum_size=MIN_SIZE, compresslevel=6)

    async def __call__(self, scope, receive, send):
        path = scope.get('path', '')
        public = path == '/' or (path.startswith('/static/') and path.endswith(('.js', '.css', '.svg')))
        if scope['type'] == 'http' and scope.get('method') in {'GET', 'HEAD'} and public and accepts_gzip(scope):
            await self.compressed(scope, receive, send)
        else:
            await self.app(scope, receive, send)
