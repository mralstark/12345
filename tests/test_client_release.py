from pathlib import Path

import httpx
from starlette.applications import Starlette
from starlette.routing import Mount

from api.client_release import ClientRelease
from api.static_compression import PublicAssetCompression


async def test_release_compresses_once_and_keeps_plain_responses_separate(tmp_path, monkeypatch):
    source = b"const title = 'Academy';\n" * 250
    (tmp_path / 'index.html').write_bytes(b'<html data-cabinet-release=""></html>')
    (tmp_path / 'app.js').write_bytes(source)
    release = ClientRelease(tmp_path)
    app = PublicAssetCompression(Starlette(routes=[Mount('/static', app=release)]))
    path = release.url('app.js')

    def reject_recompression(*args, **kwargs):
        raise AssertionError('The request must use the already compressed release')

    monkeypatch.setattr('api.client_release.gzip.compress', reject_recompression)
    monkeypatch.setattr('api.client_release.gzip.GzipFile', reject_recompression)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        for encoding, expected in [('gzip', True), ('identity', False), ('br, GZip;q=0.5', True),
                                   ('gzip;q=0, *;q=1', False), ('gzip', True)]:
            headers = {'Accept-Encoding': encoding}
            response = await client.get(path, headers=headers)
            assert response.content == source
            assert 'Accept-Encoding' in response.headers['vary']
            assert (response.headers.get('content-encoding') == 'gzip') is expected
            size = int(response.headers['content-length'])
            assert (size < len(source)) is expected
            head = await client.head(path, headers=headers)
            assert not head.content and int(head.headers['content-length']) == size
        assert (await client.get('/static/app.js?v=stale')).status_code == 409


async def test_workspace_styles_share_one_versioned_request(tmp_path: Path):
    (tmp_path / 'index.html').write_text(
        '<link rel="stylesheet" href="/static/entry.css" />'
        '<link data-workspace-style href="/static/z.css" />'
        '<link data-workspace-style href="/static/a.css" />', encoding='utf8')
    (tmp_path / 'entry.css').write_bytes(b'body{}')
    (tmp_path / 'z.css').write_bytes(b'.z{}')
    (tmp_path / 'a.css').write_bytes(b'.a{}')
    release = ClientRelease(tmp_path)
    assert release.html.count('data-workspace-style') == 1
    assert release.url('entry.css') in release.html
    assert release.url('workspace.css') in release.html
    app = Starlette(routes=[Mount('/static', app=release)])
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        reply = await client.get(release.url('workspace.css'))
        assert reply.status_code == 200 and reply.content == b'.z{}\n.a{}'
        assert 'immutable' in reply.headers['cache-control']
        assert (await client.get('/static/workspace.css?v=stale')).status_code == 409


async def test_nested_imports_share_one_immutable_release(tmp_path: Path):
    (tmp_path / 'features').mkdir()
    (tmp_path / 'index.html').write_text('<script data-cabinet-release="" data-app="/static/app.js"></script>', encoding='utf8')
    (tmp_path / 'app.js').write_text("import './features/feed.js'", encoding='utf8')
    nested = tmp_path / 'features/feed.js'
    nested.write_bytes(b'export const generation=1;')
    initial = ClientRelease(tmp_path)
    nested.write_bytes(b'export const generation=2;')
    updated = ClientRelease(tmp_path)
    assert initial.version != updated.version
    assert f'data-cabinet-release="{initial.version}"' in initial.html

    for release in (initial, updated):
        app = Starlette(routes=[Mount('/static', app=release)])
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            url = f'/static/_release/{initial.version}/features/feed.js'
            reply = await client.get(url)
            if release is initial:
                assert reply.content == b'export const generation=1;'
                assert 'immutable' in reply.headers['cache-control']
                head = await client.head(url)
                assert head.content == b''
                assert int(head.headers['content-length']) == len(reply.content)
                continue
            assert reply.status_code == 409 and reply.headers['cache-control'] == 'no-store'
            stale = await client.get(f'/static/app.js?v={initial.version}')
            assert stale.status_code == 409
            live = await client.get(f'/static/_release/{updated.version}/features/feed.js')
            assert live.content == nested.read_bytes()
