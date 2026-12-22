#!/usr/bin/env python3
"""
Proxmox Balance Manager - Flask API (with caching)
Reads from cache file for fast responses.

This is the application entry point. All route handlers live in
proxbalance/routes/ as Flask Blueprints; core logic lives in
proxbalance/ domain modules (scoring, recommendations, migrations, etc.).
"""

import hmac
import os
import subprocess
from flask import Flask, request, jsonify, send_from_directory
from flask_cors import CORS
from flask_compress import Compress
from update_manager import UpdateManager

from proxbalance.config_manager import (
    BASE_PATH, CACHE_FILE, GIT_REPO_PATH, SESSIONS_DIR, load_config, load_api_key,
)
from proxbalance.cache import CacheManager
from proxbalance.db import init_db
from proxbalance.routes import register_blueprints
from proxbalance.error_handlers import register_error_handlers
from proxbalance.csrf import provided_api_key, register_csrf_protection

# ---------------------------------------------------------------------------
# Flask application
# ---------------------------------------------------------------------------

# No static folder: the working directory holds config.json, the database and
# the backups. nginx serves the web interface from its own root.
app = Flask(__name__, static_folder=None)

# CORS: restrict to configured origins, or same-origin only by default
_startup_cfg = load_config()
_cors_origins = _startup_cfg.get('cors_origins', []) if not _startup_cfg.get('error') else []
CORS(app, origins=_cors_origins)
Compress(app)


# ---------------------------------------------------------------------------
# Optional API key authentication
# ---------------------------------------------------------------------------

@app.before_request
def _check_api_key():
    """Require API key if configured. Skip for health endpoint and non-API paths."""
    if not request.path.startswith('/api/') or request.path == '/api/health':
        return None
    api_key = load_api_key()
    if not api_key:
        return None
    # Accept key via Authorization: Bearer <key> or X-API-Key header
    provided = provided_api_key()
    if not provided or not hmac.compare_digest(provided, api_key):
        return jsonify({"error": True, "message": "Invalid or missing API key"}), 401
    return None


# ---------------------------------------------------------------------------
# CSRF protection: block cross-site POST/PUT/PATCH/DELETE on /api/
# (see proxbalance/csrf.py). Registered after the API key check, so a
# request with a valid key header skips the origin check there.
# ---------------------------------------------------------------------------

register_csrf_protection(app, load_config)

# ---------------------------------------------------------------------------
# Shared state accessible via current_app.config in blueprints
# ---------------------------------------------------------------------------

GIT_CMD = '/usr/bin/git'

# Update manager (used by system blueprint)
update_manager = UpdateManager(GIT_REPO_PATH, GIT_CMD)
app.config['update_manager'] = update_manager

# In-memory cache with 60-second TTL (used by all data-reading blueprints)
cache_manager = CacheManager(cache_file=CACHE_FILE, ttl_seconds=60)
app.config['cache_manager'] = cache_manager

# Ensure evacuation sessions directory exists
if not os.path.exists(SESSIONS_DIR):
    os.makedirs(SESSIONS_DIR, exist_ok=True)

# Initialize SQLite database (schema + one-time JSON migration)
init_db()

# ---------------------------------------------------------------------------
# Sync systemd collector timer with configured interval on startup
# ---------------------------------------------------------------------------

_update_timer_script = os.path.join(BASE_PATH, 'update_timer.py')
_venv_python = os.path.join(BASE_PATH, 'venv', 'bin', 'python3')
if os.path.exists(_update_timer_script) and os.path.exists(_venv_python):
    try:
        subprocess.run(
            [_venv_python, _update_timer_script],
            capture_output=True, timeout=10, check=False,
        )
    except Exception:
        pass  # Non-fatal — timer will use whatever is on disk

# ---------------------------------------------------------------------------
# Register all route blueprints
# ---------------------------------------------------------------------------

register_blueprints(app)
register_error_handlers(app)

# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def _register_dev_frontend() -> None:
    """Serve the built web interface when running without nginx (development).

    Only the interface's own files, never the working directory.
    """
    @app.route('/<any("manifest.json", "sw.js"):name>')
    def _dev_root_file(name):
        return send_from_directory(BASE_DIR, name)

    @app.route('/assets/<path:name>')
    def _dev_asset(name):
        return send_from_directory(os.path.join(BASE_DIR, 'assets'), name)


BASE_DIR = os.path.dirname(os.path.abspath(__file__))

if __name__ == "__main__":
    _register_dev_frontend()
    app.run(host=os.environ.get('PROXBALANCE_BIND', '127.0.0.1'), port=5000, debug=False)
