"""/api/permissions: an unknown answer is not reported as migrate permission."""
import pytest
from flask import Flask

from proxbalance.routes import config as config_routes


class _Node:
    """Chainable stand-in for proxmoxer: any attribute or call returns itself."""

    def __init__(self, migrate_error):
        self._err = migrate_error
        self._path = []

    def __getattr__(self, name):
        self._path.append(name)
        return self

    def __call__(self, *a, **k):
        return self

    def get(self, **params):
        path, self._path = self._path, []
        if path and path[-1] == 'migrate':
            raise self._err
        if path[-2:] == ['cluster', 'resources']:
            return [{'node': 'a', 'vmid': 100}]
        if path[-1] == 'permissions':
            return {}
        return []


@pytest.fixture
def make_client(monkeypatch):
    def _make(err):
        monkeypatch.setattr(config_routes, 'load_config', lambda: {
            'proxmox_api_token_id': 'u@pve!t', 'proxmox_api_token_secret': 's'})
        monkeypatch.setattr(config_routes, 'get_proxmox_client', lambda c: _Node(err))
        app = Flask(__name__)
        app.register_blueprint(config_routes.config_bp)
        return app.test_client()
    return _make


def test_timeout_is_not_full_access(make_client):
    body = make_client(TimeoutError('read timed out')).get('/api/permissions').get_json()
    assert body['can_migrate'] is False
    assert body['permission_verified'] is False
    assert 'could not be checked' in body['reason']
    assert 'read timed out' in body['reason']


def test_403_is_denied(make_client):
    body = make_client(Exception('403 Forbidden')).get('/api/permissions').get_json()
    assert body['can_migrate'] is False
    assert 'permission denied' in body['reason']
