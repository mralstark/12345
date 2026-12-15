import os
import time
import ssl
from pathlib import Path
from unittest.mock import Mock, call, patch

import pytest

from scripts.operations_watch import api_issues, backup_fresh, record_state, tls_context, health_url
from utils.bot_health import BotHealth


def test_monitor_unit_loads_sealed_config_and_can_record_private_state():
    from configparser import ConfigParser

    unit = ConfigParser(interpolation=None)
    unit.read(Path(__file__).resolve().parents[1] / "deploy" / "bratstvo-monitor.service", encoding="utf-8")
    service = unit["Service"]
    assert service["LoadCredential"] == "data-keyring:/run/bratstvo-keys/data-keyring.json"
    assert service["LimitCORE"] == service["MemorySwapMax"] == "0"
    assert service["StateDirectory"] == "bratstvo-monitor"
    assert service["StateDirectoryMode"] == "0700"
    assert "/var/lib/bratstvo-monitor" in service["ReadWritePaths"].split()


def test_monitor_requires_authenticated_modern_tls_and_https():
    context = tls_context()
    assert context.minimum_version >= ssl.TLSVersion.TLSv1_2
    assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
    assert health_url("file:///etc/passwd") is False
    assert health_url("http://example.test/healthz") is False


@pytest.mark.parametrize("health,ready,expected", [
    (200, 200, []),
    (200, 503, ["https-readiness"]),
    (500, 200, ["https-health"]),
    (502, 302, ["https-health", "https-readiness"]),
])
def test_monitor_probes_liveness_and_readiness_independently(health, ready, expected):
    with patch("scripts.operations_watch.http.client.HTTPSConnection") as https:
        connection = https.return_value
        connection.getresponse.side_effect = [
            Mock(status=status, read=Mock(return_value=b'{"status":"ok"}'))
            for status in (health, ready)
        ]
        assert api_issues("https://cabinet.example.test:8443/") == expected
        assert [item.args for item in https.call_args_list] == [("cabinet.example.test", 8443)] * 2
        assert connection.request.call_args_list == [call("GET", "/healthz"), call("GET", "/readyz")]
        assert connection.close.call_count == 2


@pytest.mark.parametrize("body", [
    b'{"status":"unavailable"}', b"<html>not an API</html>", b'{"status":"ok"}' + b" " * 1024,
])
def test_monitor_rejects_invalid_ready_response(body):
    with patch("scripts.operations_watch.http.client.HTTPSConnection") as https:
        response = https.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = body
        assert not health_url("https://cabinet.example.test/readyz")


def test_monitor_never_probes_another_path_or_sends_credentials():
    with patch("scripts.operations_watch.http.client.HTTPSConnection") as https:
        for origin in (None, "https://user@cabinet.example.test", "https://cabinet.example.test/other",
                       "https://cabinet.example.test/?query", "https://cabinet.example.test/#fragment"):
            assert api_issues(origin) == ["https-health", "https-readiness"]
        https.assert_not_called()


def test_backup_age_and_authentication_are_both_required(tmp_path):
    now = time.time()
    assert not backup_fresh(tmp_path, now)
    archive = tmp_path / "bratstvo-test.tar.gz.enc"
    archive.write_bytes(b"synthetic")
    assert not backup_fresh(tmp_path, now + 10)
    Path(str(archive) + ".hmac").write_bytes(b"synthetic-tag")
    assert backup_fresh(tmp_path, now + 10)
    assert not backup_fresh(tmp_path, now + 37 * 3600)
    os.utime(archive, (now + 100, now + 100))
    assert not backup_fresh(tmp_path, now)


def test_monitor_records_failure_and_recovery_without_sensitive_context(tmp_path, capsys):
    directory = tmp_path / "private"
    directory.mkdir(mode=0o700)
    first = record_state(directory, ["database"], now=100)
    assert first["consecutive_failures"] == 1
    assert record_state(directory, ["database"], now=200)["consecutive_failures"] == 2
    recovered = record_state(directory, [], now=300)
    assert recovered["consecutive_failures"] == 0
    assert recovered["last_healthy_at"] == 300
    assert '"issues": []' in capsys.readouterr().out


def test_monitor_requires_the_current_systemd_process_and_live_polling(tmp_path,monkeypatch):
    import sys
    from types import SimpleNamespace
    from scripts import operations_watch
    monkeypatch.setenv("INVOCATION_ID","a"*32)
    health=BotHealth(tmp_path/"health.json")
    health.data.update(phase="polling",last_poll_success_at=time.time(),setup_pending=False,notifier_running=True)
    health.write()
    monkeypatch.setattr("config.BOT_HEALTH_FILE",health.path)
    monkeypatch.setitem(sys.modules,"pwd",SimpleNamespace(getpwnam=lambda name:SimpleNamespace(pw_uid=os.getuid() if os.name=="posix" else 0)))
    properties=f"MainPID={os.getpid()}\nInvocationID={'a'*32}\nUser=synthetic\n"
    monkeypatch.setattr(operations_watch.subprocess,"run",lambda *args,**kwargs:SimpleNamespace(stdout=properties))
    assert operations_watch.bot_readiness()==[]
    health.data["last_poll_success_at"]=time.time()-200;health.write()
    assert operations_watch.bot_readiness()==["bot-polling-stale"]
    health.data["invocation_id"]="b"*32;health.write()
    assert operations_watch.bot_readiness()==["bot-state-unavailable"]
