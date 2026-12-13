"""A content-based release shared by the entry HTML and every executable asset."""
import gzip
from pathlib import Path
import re
from urllib.parse import parse_qs

from starlette.responses import HTMLResponse, Response
from starlette.staticfiles import StaticFiles

from api.static_compression import MIN_SIZE, accepts_gzip
from utils.client_assets import asset_names, release_id


class ClientRelease(StaticFiles):
    def __init__(self, directory: Path):
        super().__init__(directory=directory)
        self.sources = {}
        names = asset_names(directory)
        self.version = release_id(directory, names)
        for name in names:
            if Path(name).suffix in {".js", ".css", ".html", ".mjs"}:
                self.sources[name] = (directory / name).read_bytes()
        template = self.sources["index.html"].decode("utf-8")
        # Keep the browser entry lightweight. The authenticated workspace
        # needs the whole cascade, in source order, without a burst of GETs.
        links = list(re.finditer(r'<link data-workspace-style href="/static/([\w./-]+\.css)"\s*/>', template))
        if links:
            parts = [self.sources[link[1]] for link in links]
            self.sources["workspace.css"] = b"\n".join(parts)
            for link in reversed(links[1:]):
                template = template[:link.start()] + template[link.end():]
            template = template.replace(links[0][0], '<link data-workspace-style href="/static/workspace.css" />', 1)
        self.html = re.sub(r'/static/([\w./-]+\.(?:m?js|css))(?=["\'])',
                           lambda match: self.url(match[1]), template)
        self.html = self.html.replace('data-cabinet-release=""',
                                      f'data-cabinet-release="{self.version}"')
        # Only package-owned bytes. No request URLs, headers, sessions or API
        # responses are kept. Rebuilding the release replaces both variants.
        self.entry = self.html.encode("utf-8")
        self.compressed = {
            name: gzip.compress(content, compresslevel=6, mtime=0)
            for name, content in self.sources.items()
            if name.endswith((".js", ".css", ".mjs")) and len(content) >= MIN_SIZE
        }
        if len(self.entry) >= MIN_SIZE:
            self.compressed["index.html"] = gzip.compress(self.entry, compresslevel=6, mtime=0)

    def _variant(self, name, content, scope, headers):
        if name in self.compressed:
            headers["Vary"] = "Accept-Encoding"
            if accepts_gzip(scope):
                headers["Content-Encoding"] = "gzip"
                content = self.compressed[name]
        headers["Content-Length"] = str(len(content))
        return content if scope["method"] == "GET" else b""

    def entry_response(self, scope):
        headers = {"Cache-Control": "no-store"}
        body = self._variant("index.html", self.entry, scope, headers)
        return HTMLResponse(body, headers=headers)

    def url(self, name):
        if name not in self.sources:
            raise ValueError(f"Missing client release file: {name}")
        return f"/static/{name}?v={self.version}"

    async def get_response(self, path, scope):
        name = path.replace("\\", "/")
        graph_version = None
        if name.startswith("_release/"):
            _, _, remainder = name.partition("/")
            graph_version, _, name = remainder.partition("/")
            if graph_version != self.version or name not in self.sources or name == "index.html":
                return Response(status_code=409, headers={"Cache-Control": "no-store"})
        if name not in self.sources or name == "index.html":
            return await super().get_response(path, scope)
        if scope["method"] not in {"GET", "HEAD"}:
            return Response(status_code=405, headers={"Allow": "GET, HEAD"})
        version = parse_qs(scope.get("query_string", b"").decode("latin-1")).get("v")
        if version and version != [self.version]:
            return Response(status_code=409, headers={"Cache-Control": "no-store"})
        headers = {"Cache-Control": "public, max-age=31536000, immutable" if (version or graph_version) else "no-cache"}
        body = self._variant(name, self.sources[name], scope, headers)
        return Response(body, media_type="text/css" if name.endswith(".css") else "text/javascript", headers=headers)
