import logging
import re

from tests.test_vk_login import tma


async def test_mutation_audit_excludes_tokens_query_body_and_names(client, world, caplog):
    user = world["leader_moscow"]
    caplog.set_level(logging.INFO, logger="uvicorn.error")
    response = await client.post("/api/me/seen?secret=synthetic-query-secret",
        headers=tma(user),
        json={"section": "news", "cursor": 0})
    assert response.status_code == 200
    audit = [record.message for record in caplog.records if record.message.startswith("security-audit ")]
    assert len(audit) == 1
    assert '"actor_id": ' + str(user.id) in audit[0]
    assert '"route": "/api/me/seen"' in audit[0]
    assert "synthetic-query-secret" not in audit[0]
    assert user.full_name not in audit[0]
    assert "Authorization" not in audit[0] and "auth_date" not in audit[0]


async def test_unauthenticated_requests_do_not_generate_actor_audit(client, caplog):
    caplog.set_level(logging.INFO, logger="uvicorn.error")
    assert (await client.post("/api/me/seen", json={"section": "news", "cursor": 0})).status_code == 401
    assert not [r for r in caplog.records if r.message.startswith("security-audit ")]


async def test_client_diagnostics_are_fixed_fields_and_require_authenticated_read(client, world, caplog):
    caplog.set_level(logging.INFO, logger="uvicorn.error")
    actor = world["leader_moscow"]
    headers = {"X-Cabinet-Signal": "1500/runtime"}
    anonymous = await client.get("/api/me", headers=headers)
    assert anonymous.status_code == 401
    valid = await client.get("/api/me?query=synthetic-secret", headers={**tma(actor), **headers})
    assert valid.status_code == 200
    assert re.fullmatch("[a-f0-9]{32}", valid.headers["X-Request-ID"])
    assert anonymous.headers["X-Request-ID"] != valid.headers["X-Request-ID"]
    for bad in ["0/ok", "1501/ok", "60100/ok", "100/ignored-secret", "1500/runtime?secret"]:
        response = await client.get("/api/me", headers={**tma(actor), "X-Cabinet-Signal": bad})
        assert response.status_code == 200
    signals = [r.message for r in caplog.records if r.message.startswith("cabinet-client ")]
    assert signals == ['cabinet-client {"ready_ms": 1500, "problem": "runtime"}']
