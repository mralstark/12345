from pathlib import Path

import httpx
from starlette.applications import Starlette
from starlette.routing import Mount

from api.client_release import ClientRelease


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
