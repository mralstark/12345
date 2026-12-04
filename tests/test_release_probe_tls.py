import ssl
from unittest.mock import Mock

import pytest

from deploy.release_bundle import probe_tls_context, verify_http


def test_release_tls_policy_preserves_certificate_and_hostname_checks():
    context = probe_tls_context()
    assert context.minimum_version >= ssl.TLSVersion.TLSv1_2
    assert context.verify_mode == ssl.CERT_REQUIRED
    assert context.check_hostname


@pytest.mark.parametrize("version,verify_mode,check_hostname", [
    (ssl.TLSVersion.MINIMUM_SUPPORTED, ssl.CERT_REQUIRED, True),
    (ssl.TLSVersion.TLSv1_2, ssl.CERT_OPTIONAL, True),
    (ssl.TLSVersion.TLSv1_2, ssl.CERT_REQUIRED, False),
])
def test_release_probe_rejects_weakened_custom_context(version, verify_mode, check_hostname):
    context = Mock(spec=ssl.SSLContext, minimum_version=version, verify_mode=verify_mode,
                   check_hostname=check_hostname)
    with pytest.raises(ValueError, match="requires TLS"):
        verify_http("localhost", 443, attempts=1, tls_context=context)
