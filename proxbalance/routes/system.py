from flask import Blueprint, jsonify, request, send_file, current_app
import json, os, re, sys, subprocess
from datetime import datetime
from typing import Optional
from proxbalance.config_manager import load_config, save_config, get_proxmox_client, CONFIG_FILE, BASE_PATH
from proxbalance.error_handlers import api_route

system_bp = Blueprint("system", __name__)


@system_bp.route("/api/ai-models", methods=["POST"])
@api_route
def get_ai_models():
    """Fetch available models from AI provider"""
    data = request.json
    provider = data.get('provider')

    if not provider:
        return jsonify({
            "success": False,
            "error": "Provider not specified"
        }), 400

    config = load_config()
    if config.get('error'):
        return jsonify({
            "success": False,
            "error": config.get('message')
        }), 500

    models = []

    if provider == 'openai':
        # Fetch OpenAI models
        stored = config.get('ai_config', {}).get('openai', {})
        stored_base = stored.get('base_url', 'https://api.openai.com/v1')
        base_url = data.get('base_url') or stored_base
        sent_key = data.get('api_key')
        if sent_key and sent_key != '***':
            api_key = sent_key
        elif base_url == stored_base:
            api_key = stored.get('api_key', '')
        else:
            # Don't hand the stored key to a URL the caller chose.
            api_key = ''

        if not api_key:
            return jsonify({
                "success": False,
                "error": "API key required"
            }), 400

        try:
            import requests
            response = requests.get(
                f"{base_url}/models",
                headers={"Authorization": f"Bearer {api_key}"},
                timeout=10
            )

            if response.status_code == 200:
                data = response.json()
                # Filter for GPT models
                models = [m['id'] for m in data.get('data', []) if 'gpt' in m['id'].lower()]
                models.sort(reverse=True)  # Newest first
            else:
                return jsonify({
                    "success": False,
                    "error": f"Failed to fetch models: {response.status_code}"
                }), 500
        except Exception as e:
            return jsonify({
                "success": False,
                "error": f"Failed to connect to OpenAI: {str(e)}"
            }), 500

    elif provider == 'anthropic':
        # Anthropic doesn't provide a public models endpoint
        # Return static list of current models
        models = [
            "claude-sonnet-4-5-20250929",
            "claude-haiku-4-5-20251001",
            "claude-3-7-sonnet-20250219",
            "claude-3-5-haiku-20241022"
        ]

    elif provider == 'local':
        # Fetch Ollama models
        base_url = data.get('base_url') or config.get('ai_config', {}).get('local', {}).get('base_url', 'http://localhost:11434')

        try:
            import requests
            response = requests.get(
                f"{base_url}/api/tags",
                timeout=10
            )

            if response.status_code == 200:
                data = response.json()
                models = [m['name'] for m in data.get('models', [])]
            else:
                return jsonify({
                    "success": False,
                    "error": f"Failed to fetch models: {response.status_code}"
                }), 500
        except Exception as e:
            return jsonify({
                "success": False,
                "error": f"Failed to connect to Ollama: {str(e)}"
            }), 500
    else:
        return jsonify({
            "success": False,
            "error": "Invalid provider"
        }), 400

    return jsonify({
        "success": True,
        "models": models
    })


@system_bp.route("/api/ai-recommendations", methods=["POST"])
@api_route
def get_ai_recommendations():
    """Get AI-enhanced migration recommendations"""
    from ai_provider import AIProviderFactory

    config = load_config()
    if config.get('error'):
        return jsonify({
            "success": False,
            "error": config.get('message')
        }), 500

    # Check if AI recommendations are enabled
    if not config.get('ai_recommendations_enabled', False):
        return jsonify({
            "success": False,
            "error": "AI recommendations are not enabled"
        }), 400

    # Load cluster cache
    from proxbalance.config_manager import CACHE_FILE
    if not os.path.exists(CACHE_FILE):
        return jsonify({
            "success": False,
            "error": "No cached data available"
        }), 503

    with open(CACHE_FILE, 'r') as f:
        cache_data = json.load(f)

    # Create AI provider
    try:
        ai_provider = AIProviderFactory.create_provider(config)
        if ai_provider is None:
            return jsonify({
                "success": False,
                "error": "AI provider not configured"
            }), 400
    except ValueError as e:
        return jsonify({
            "success": False,
            "error": str(e)
        }), 400

    # Get analysis period and maintenance nodes from request
    request_data = request.json if request.json else {}
    analysis_period = request_data.get("analysis_period", "24h")
    maintenance_nodes = set(request_data.get("maintenance_nodes", []))

    # Prepare metrics for AI analysis - exclude maintenance nodes
    all_nodes = cache_data.get("nodes", {})
    active_nodes = {k: v for k, v in all_nodes.items() if k not in maintenance_nodes}

    metrics = {
        "timestamp": cache_data.get("collected_at"),
        "summary": cache_data.get("summary", {}),
        "nodes": active_nodes,
        "guests": cache_data.get("guests", {}),
        "thresholds": request_data,
        "analysis_period": analysis_period,
        "period_description": {
            "1h": "last hour",
            "6h": "last 6 hours",
            "24h": "last 24 hours",
            "7d": "last 7 days",
            "30d": "last 30 days"
        }.get(analysis_period, "last 24 hours"),
        "maintenance_nodes": list(maintenance_nodes)
    }

    # Get AI recommendations
    recommendations = ai_provider.get_recommendations(metrics)

    # Enrich AI recommendations with actual guest names and validate nodes
    if recommendations.get("success") and recommendations.get("recommendations"):
        guests_dict = cache_data.get("guests", {})
        nodes_dict = cache_data.get("nodes", {})

        # Exclude maintenance nodes from valid targets (already loaded above)
        valid_nodes = [n for n in nodes_dict.keys() if n not in maintenance_nodes]

        # Filter out invalid recommendations
        valid_recommendations = []

        for rec in recommendations["recommendations"]:
            vmid = str(rec.get("vmid", ""))

            # Enrich with actual guest data
            if vmid in guests_dict:
                guest = guests_dict[vmid]
                rec["name"] = guest.get("name", f"VM-{vmid}")
                rec["type"] = guest.get("type", "VM")
                rec["source_node"] = guest.get("node", rec.get("source_node", "unknown"))
            else:
                # Skip recommendations for non-existent guests
                continue

            # Validate and fix target_node
            target_node = rec.get("target_node")
            source_node = rec.get("source_node")

            # Skip if source and target are the same (no migration needed)
            if source_node == target_node:
                continue

            if target_node not in valid_nodes:
                # Find best alternative target node (not the source node)
                available_targets = [n for n in valid_nodes if n != source_node]
                if available_targets:
                    # Choose node with lowest load
                    best_node = min(available_targets,
                                  key=lambda n: nodes_dict[n]["metrics"]["current_cpu"] +
                                               nodes_dict[n]["metrics"]["current_mem"])
                    old_target = target_node
                    rec["target_node"] = best_node
                    # Replace all mentions of the invalid node in reasoning
                    reasoning = rec.get("reasoning", "")
                    reasoning = reasoning.replace(old_target, best_node)
                    rec["reasoning"] = reasoning
                else:
                    # No valid target, skip this recommendation
                    continue

            valid_recommendations.append(rec)

        recommendations["recommendations"] = valid_recommendations

        # Validate and fix predicted issues
        if "predicted_issues" in recommendations:
            valid_issues = []
            for issue in recommendations["predicted_issues"]:
                node = issue.get("node")
                confidence = issue.get("confidence", 0)

                # Skip invalid nodes or NaN confidence
                if node not in valid_nodes:
                    continue
                if not isinstance(confidence, (int, float)) or confidence != confidence:  # Check for NaN
                    continue

                valid_issues.append(issue)

            recommendations["predicted_issues"] = valid_issues

    return jsonify(recommendations)


@system_bp.route("/api/system/info", methods=["GET"])
@api_route
def system_info():
    """Get system information including version and update status"""
    update_manager = current_app.config['update_manager']
    version_info = update_manager.get_version_info()
    # Pass config for update-available notifications
    config = load_config()
    update_info = update_manager.check_for_updates(config=config if not config.get('error') else None)

    # Combine version and update information
    system_data = {
        "success": True,
        "version": version_info['version'],
        "commit": version_info['commit'],
        "branch": version_info['branch'],
        "latest_tag": version_info['latest_tag'],
        "on_release": version_info['on_release'],
        "last_commit_date": version_info['last_commit_date'],
        "updates_available": update_info.get('update_available', False),
        "update_type": update_info.get('update_type'),
        "current_version": update_info.get('current_version'),
        "latest_version": update_info.get('latest_version'),
        "commits_behind": update_info.get('commits_behind', 0),
        "changelog": update_info.get('changelog', []),
        "update_channel": update_info.get('channel'),
        "latest_release": update_info.get('release'),
        "update_check_error": update_info.get('error'),
        "update_in_progress": update_manager.update_status().get('state') == 'running'
    }

    return jsonify(system_data)

@system_bp.route("/api/system/check-update", methods=["GET"])
def check_update():
    """Check if updates are available"""
    try:
        update_manager = current_app.config['update_manager']
        config = load_config()
        force = request.args.get('force') in ('1', 'true', 'yes')
        update_info = update_manager.check_for_updates(
            config=config if not config.get('error') else None, force=force)
        return jsonify(update_info)
    except Exception as e:
        return jsonify({
            "error": str(e),
            "update_available": False
        }), 500

@system_bp.route("/api/system/update", methods=["POST"])
def update_system():
    """Start an update to the newest version on the configured channel.

    Returns as soon as the update runner has started; poll
    /api/system/update-status for progress. The runner restarts the API, so
    expect that endpoint to be briefly unreachable.
    """
    update_manager = current_app.config['update_manager']
    config = load_config()
    result = update_manager.perform_update(config=config if not config.get('error') else None)
    status_code = 200 if result.get('success', False) else 500
    if result.get('started') or not result.get('success', False):
        from proxbalance import audit_log
        if result.get('started'):
            audit_log.record('update.start', f"Update to {result.get('target')} started", source='user',
                             subject=result.get('target'), details={'target': result.get('target')})
        else:
            audit_log.record('update.failed', f"Update not started: {result.get('error') or 'unknown error'}",
                             source='user', subject='update')
    return jsonify(result), status_code


@system_bp.route("/api/system/update-status", methods=["GET"])
def update_status():
    """Progress or result of the last update run (state: idle, running,
    succeeded, failed or rolled_back, plus the finished steps)."""
    update_manager = current_app.config['update_manager']
    return jsonify(update_manager.update_status())


@system_bp.route("/api/system/update-channel", methods=["POST"])
@api_route
def set_update_channel():
    """Choose which updates this install receives: stable, beta or dev."""
    import release_updater
    channel = (request.get_json(silent=True) or {}).get('channel')
    if channel not in release_updater.CHANNELS:
        return jsonify({"success": False, "error": True,
                        "message": f"Channel must be one of: {', '.join(release_updater.CHANNELS)}"}), 400
    config = load_config()
    if config.get('error'):
        return jsonify({"success": False, "error": True, "message": config.get('message', 'Config unreadable')}), 500
    config.setdefault('updates', {})['channel'] = channel
    if not save_config(config):
        return jsonify({"success": False, "error": True, "message": "Could not save config.json"}), 500
    update_manager = current_app.config['update_manager']
    return jsonify({"success": True, "channel": channel,
                    "update": update_manager.check_for_updates(config=config, force=True)})

@system_bp.route("/api/system/restart-service", methods=["POST"])
def restart_service():
    """Restart a ProxBalance service"""
    update_manager = current_app.config['update_manager']
    data = request.get_json()
    service = data.get('service', 'proxmox-balance')
    result = update_manager.restart_service(service)
    if result.get('success'):
        from proxbalance import audit_log
        audit_log.record('service.restart', f"Restarted {service}", source='user', subject=service)
    status_code = 200 if result.get('success', False) else (400 if 'Invalid service' in result.get('error', '') else 500)
    return jsonify(result), status_code


@system_bp.route("/api/system/change-host", methods=["POST"])
@api_route
def change_host():
    """Change the Proxmox host in config.json"""
    data = request.get_json()
    new_host = data.get('host', '').strip()

    if not new_host:
        return jsonify({
            "success": False,
            "error": "Host is required"
        }), 400

    # SSRF validation: block obviously dangerous targets
    import ipaddress
    _host_lower = new_host.lower()

    # Block full URL injection (host should be a bare hostname or IP, not a URL)
    if '://' in new_host:
        return jsonify({
            "success": False,
            "error": "Invalid host: provide a hostname or IP address, not a URL"
        }), 400

    # Block cloud metadata endpoints
    if 'metadata' in _host_lower or _host_lower in (
        'metadata.google.internal', '169.254.169.254',
    ):
        return jsonify({
            "success": False,
            "error": "Invalid host: cloud metadata endpoints are not allowed"
        }), 400

    # Block loopback and link-local addresses
    try:
        addr = ipaddress.ip_address(new_host)
        if addr.is_loopback or addr.is_link_local:
            return jsonify({
                "success": False,
                "error": "Invalid host: loopback and link-local addresses are not allowed"
            }), 400
    except ValueError:
        # Not a bare IP — check hostname patterns
        if _host_lower in ('localhost', 'localhost.localdomain'):
            return jsonify({
                "success": False,
                "error": "Invalid host: loopback hostnames are not allowed"
            }), 400

    # Load current config
    config_data = load_config()
    if config_data.get('error'):
        return jsonify({
            "success": False,
            "error": config_data.get('message')
        }), 500

    # Get API credentials for testing
    api_token_id = config_data.get('proxmox_api_token_id', '')
    api_token_secret = config_data.get('proxmox_api_token_secret', '')

    if not api_token_id or not api_token_secret:
        return jsonify({
            "success": False,
            "error": "API token not configured. Please configure API credentials first."
        }), 400

    # Test connection to new host
    import requests
    import urllib3
    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

    test_url = f"https://{new_host}:8006/api2/json/version"
    headers = {
        "Authorization": f"PVEAPIToken={api_token_id}={api_token_secret}"
    }

    try:
        response = requests.get(test_url, headers=headers, verify=False, timeout=5)

        if response.status_code == 401:
            return jsonify({
                "success": False,
                "error": f"Authentication failed on {new_host}. Please check your API token credentials."
            }), 400
        elif response.status_code != 200:
            return jsonify({
                "success": False,
                "error": f"Failed to connect to {new_host}. HTTP {response.status_code}: {response.text[:100]}"
            }), 400

        # Verify it's actually a Proxmox server
        version_data = response.json().get('data', {})
        if not version_data.get('version'):
            return jsonify({
                "success": False,
                "error": f"{new_host} responded but doesn't appear to be a Proxmox VE server"
            }), 400

    except requests.exceptions.Timeout:
        return jsonify({
            "success": False,
            "error": f"Connection to {new_host}:8006 timed out. Please verify the host is reachable."
        }), 400
    except requests.exceptions.ConnectionError:
        return jsonify({
            "success": False,
            "error": f"Cannot connect to {new_host}:8006. Please verify the hostname/IP and that the Proxmox API is accessible."
        }), 400
    except Exception as e:
        return jsonify({
            "success": False,
            "error": f"Connection test failed: {str(e)}"
        }), 400

    # Connection test passed, update config
    config_data['proxmox_host'] = new_host

    # Write updated config atomically
    if not save_config(config_data):
        return jsonify({
            "success": False,
            "error": "Failed to save configuration"
        }), 500

    # Restart collector service to apply changes
    subprocess.run(
        ['/bin/systemctl', 'restart', 'proxmox-collector.service'],
        capture_output=True,
        timeout=10
    )

    return jsonify({
        "success": True,
        "message": f"Proxmox host updated to {new_host} and verified successfully"
    })


@system_bp.route("/api/settings/collection", methods=["POST"])
@api_route
def update_collection_settings():
    """Update collection optimization settings"""
    data = request.get_json()

    # Validate input
    interval = data.get('collection_interval_minutes')
    if interval and (not isinstance(interval, int) or interval < 1 or interval > 240):
        return jsonify({
            "success": False,
            "error": "Collection interval must be between 1 and 240 minutes"
        }), 400

    opt_config = data.get('collection_optimization', {})
    max_workers = opt_config.get('max_parallel_workers')
    if max_workers and (not isinstance(max_workers, int) or max_workers < 1 or max_workers > 10):
        return jsonify({
            "success": False,
            "error": "Max parallel workers must be between 1 and 10"
        }), 400

    prom_config = data.get('prometheus')
    if prom_config is not None:
        prom_url = (prom_config.get('url') or '').strip() if isinstance(prom_config, dict) else None
        if prom_url is None or (prom_url and not re.match(r'^https?://[^\s/]+', prom_url)):
            return jsonify({
                "success": False,
                "error": "Prometheus URL must start with http:// or https://, or be empty"
            }), 400

    # Load current config
    config_data = load_config()
    if config_data.get('error'):
        return jsonify({
            "success": False,
            "error": config_data.get('message')
        }), 500

    # Update collection settings
    if prom_config is not None:
        config_data.setdefault('prometheus', {})['url'] = prom_url.rstrip('/')

    if interval:
        config_data['collection_interval_minutes'] = interval

    if opt_config:
        if 'collection_optimization' not in config_data:
            config_data['collection_optimization'] = {}
        config_data['collection_optimization'].update(opt_config)

    # Write updated config atomically
    if not save_config(config_data):
        return jsonify({
            "success": False,
            "error": "Failed to save configuration"
        }), 500

    # Update systemd timer
    timer_warning = None
    try:
        subprocess.run(
            ['/opt/proxmox-balance-manager/venv/bin/python3',
             '/opt/proxmox-balance-manager/update_timer.py'],
            capture_output=True,
            timeout=10,
            check=True
        )
    except Exception as e:
        timer_warning = f"Settings saved but timer update failed: {e}"
        print(f"Warning: Failed to update timer: {e}", file=sys.stderr)

    response = {
        "success": True,
        "message": "Collection settings updated successfully"
    }
    if timer_warning:
        response["warning"] = timer_warning

    return jsonify(response)


@system_bp.route("/api/settings/prometheus/test", methods=["POST"])
@api_route
def test_prometheus():
    """Query a Prometheus URL for GPU series and report which nodes have a GPU.

    Body: ``{"url": "http://192.168.1.50:9090"}``; uses the saved URL when
    none is given. Nothing is saved.
    """
    from proxbalance.gpu_metrics import PrometheusError, gpu_summary
    data = request.get_json(silent=True) or {}
    url = (data.get('url') or (load_config().get('prometheus') or {}).get('url') or '').strip()
    if not re.match(r'^https?://[^\s/]+', url):
        return jsonify({"success": False, "error": "Enter a Prometheus URL starting with http:// or https://"}), 400
    try:
        gpus = gpu_summary(url)
    except PrometheusError as e:
        return jsonify({"success": False, "error": f"The test failed: {e}. Check the address and that ProxBalance can reach it."}), 502
    return jsonify({
        "success": True,
        "gpus": [{"node": node, **info} for node, info in sorted(gpus.items())],
    })


@system_bp.route("/api/settings/recommendation-thresholds", methods=["GET"])
@api_route
def get_recommendation_thresholds():
    """Get recommendation threshold settings from config."""
    config = load_config()
    thresholds = config.get('recommendation_thresholds', {})
    return jsonify({
        "success": True,
        "thresholds": {
            "cpu_threshold": thresholds.get('cpu_threshold', 60),
            "mem_threshold": thresholds.get('mem_threshold', 70),
            "iowait_threshold": thresholds.get('iowait_threshold', 30),
        }
    })


@system_bp.route("/api/settings/recommendation-thresholds", methods=["POST"])
@api_route
def update_recommendation_thresholds():
    """Update recommendation threshold settings in config.json."""
    data = request.get_json()

    cpu = data.get('cpu_threshold')
    mem = data.get('mem_threshold')
    iowait = data.get('iowait_threshold')

    # Validate
    for name, val in [('cpu_threshold', cpu), ('mem_threshold', mem), ('iowait_threshold', iowait)]:
        if val is not None:
            try:
                val = float(val)
            except (TypeError, ValueError):
                return jsonify({"success": False, "error": f"{name} must be a number"}), 400
            if val < 1 or val > 100:
                return jsonify({"success": False, "error": f"{name} must be between 1 and 100"}), 400

    config_data = load_config()
    if config_data.get('error'):
        return jsonify({
            "success": False,
            "error": config_data.get('message')
        }), 500

    if 'recommendation_thresholds' not in config_data:
        config_data['recommendation_thresholds'] = {}

    if cpu is not None:
        config_data['recommendation_thresholds']['cpu_threshold'] = float(cpu)
    if mem is not None:
        config_data['recommendation_thresholds']['mem_threshold'] = float(mem)
    if iowait is not None:
        config_data['recommendation_thresholds']['iowait_threshold'] = float(iowait)

    if not save_config(config_data):
        return jsonify({
            "success": False,
            "error": "Failed to save configuration"
        }), 500

    return jsonify({
        "success": True,
        "message": "Recommendation thresholds updated",
        "thresholds": config_data['recommendation_thresholds']
    })


@system_bp.route("/api/system/token-permissions", methods=["POST"])
@api_route
def change_token_permissions():
    """Change API token permissions"""
    data = request.get_json()
    token_id = data.get('token_id', '')
    permission_level = data.get('permission_level', 'readonly')

    if not token_id:
        return jsonify({
            "success": False,
            "error": "Token ID is required"
        }), 400

    # Parse token_id (format: user@realm!tokenname)
    if '!' not in token_id:
        return jsonify({
            "success": False,
            "error": "Invalid token ID format. Expected: user@realm!tokenname"
        }), 400

    user_part, token_name = token_id.split('!', 1)

    # Remove existing permissions
    subprocess.run(
        ['/usr/bin/pveum', 'acl', 'delete', '/', '--tokens', token_id],
        capture_output=True,
        timeout=10
    )
    subprocess.run(
        ['/usr/bin/pveum', 'acl', 'delete', '/', '--users', user_part],
        capture_output=True,
        timeout=10
    )

    # Apply new permissions
    try:
        if permission_level == 'readonly':
            # Read-only: PVEAuditor
            subprocess.run(
                ['/usr/bin/pveum', 'acl', 'modify', '/', '--users', user_part, '--roles', 'PVEAuditor'],
                capture_output=True,
                text=True,
                timeout=10,
                check=True
            )
            subprocess.run(
                ['/usr/bin/pveum', 'acl', 'modify', '/', '--tokens', token_id, '--roles', 'PVEAuditor'],
                capture_output=True,
                text=True,
                timeout=10,
                check=True
            )
        else:
            # Full: PVEAuditor + PVEVMAdmin
            subprocess.run(
                ['/usr/bin/pveum', 'acl', 'modify', '/', '--users', user_part, '--roles', 'PVEAuditor'],
                capture_output=True,
                text=True,
                timeout=10,
                check=True
            )
            subprocess.run(
                ['/usr/bin/pveum', 'acl', 'modify', '/', '--users', user_part, '--roles', 'PVEVMAdmin'],
                capture_output=True,
                text=True,
                timeout=10,
                check=True
            )
            subprocess.run(
                ['/usr/bin/pveum', 'acl', 'modify', '/', '--tokens', token_id, '--roles', 'PVEAuditor'],
                capture_output=True,
                text=True,
                timeout=10,
                check=True
            )
            subprocess.run(
                ['/usr/bin/pveum', 'acl', 'modify', '/', '--tokens', token_id, '--roles', 'PVEVMAdmin'],
                capture_output=True,
                text=True,
                timeout=10,
                check=True
            )
    except subprocess.CalledProcessError as e:
        return jsonify({
            "success": False,
            "error": f"Failed to update permissions: {e.stderr if e.stderr else str(e)}"
        }), 500

    return jsonify({
        "success": True,
        "message": f"Token permissions updated to {permission_level}"
    })


@system_bp.route("/api/system/recreate-token", methods=["POST"])
@api_route
def recreate_token():
    """Recreate API token (delete old, create new)"""
    data = request.get_json()
    token_id = data.get('token_id', '')
    permission_level = data.get('permission_level', 'readonly')

    if not token_id:
        return jsonify({
            "success": False,
            "error": "Token ID is required"
        }), 400

    # Parse token_id
    if '!' not in token_id:
        return jsonify({
            "success": False,
            "error": "Invalid token ID format"
        }), 400

    user_part, token_name = token_id.split('!', 1)

    # Delete old token
    subprocess.run(
        ['/usr/bin/pveum', 'user', 'token', 'remove', user_part, token_name],
        capture_output=True,
        timeout=10
    )

    try:
        # Create new token
        result = subprocess.run(
            ['/usr/bin/pveum', 'user', 'token', 'add', user_part, token_name, '--privsep', '0'],
            capture_output=True,
            text=True,
            timeout=10,
            check=True
        )

        # Extract token secret from output
        import re
        secret_match = re.search(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', result.stdout)
        if not secret_match:
            return jsonify({
                "success": False,
                "error": "Failed to extract token secret from output"
            }), 500

        token_secret = secret_match.group(0)

        # Apply permissions
        if permission_level == 'readonly':
            subprocess.run(['/usr/bin/pveum', 'acl', 'modify', '/', '--users', user_part, '--roles', 'PVEAuditor'], check=True, timeout=10)
            subprocess.run(['/usr/bin/pveum', 'acl', 'modify', '/', '--tokens', token_id, '--roles', 'PVEAuditor'], check=True, timeout=10)
        else:
            subprocess.run(['/usr/bin/pveum', 'acl', 'modify', '/', '--users', user_part, '--roles', 'PVEAuditor'], check=True, timeout=10)
            subprocess.run(['/usr/bin/pveum', 'acl', 'modify', '/', '--users', user_part, '--roles', 'PVEVMAdmin'], check=True, timeout=10)
            subprocess.run(['/usr/bin/pveum', 'acl', 'modify', '/', '--tokens', token_id, '--roles', 'PVEAuditor'], check=True, timeout=10)
            subprocess.run(['/usr/bin/pveum', 'acl', 'modify', '/', '--tokens', token_id, '--roles', 'PVEVMAdmin'], check=True, timeout=10)
    except subprocess.CalledProcessError as e:
        return jsonify({
            "success": False,
            "error": f"Failed to recreate token: {e.stderr if e.stderr else str(e)}"
        }), 500

    # Update config.json with new token secret
    config_data = load_config()
    if config_data.get('error'):
        return jsonify({
            "success": False,
            "error": "Token recreated but failed to update config: " + config_data.get('message', '')
        }), 500

    config_data['proxmox_api_token_secret'] = token_secret

    if not save_config(config_data):
        return jsonify({
            "success": False,
            "error": "Token recreated but failed to save config"
        }), 500

    return jsonify({
        "success": True,
        "message": "Token recreated successfully",
        "token_secret": token_secret
    })


@system_bp.route("/api/system/delete-token", methods=["POST"])
@api_route
def delete_token():
    """Delete API token"""
    data = request.get_json()
    token_id = data.get('token_id', '')

    if not token_id:
        return jsonify({
            "success": False,
            "error": "Token ID is required"
        }), 400

    # Parse token_id
    if '!' not in token_id:
        return jsonify({
            "success": False,
            "error": "Invalid token ID format"
        }), 400

    user_part, token_name = token_id.split('!', 1)

    # Delete token
    result = subprocess.run(
        ['/usr/bin/pveum', 'user', 'token', 'remove', user_part, token_name],
        capture_output=True,
        text=True,
        timeout=10
    )

    if result.returncode != 0:
        return jsonify({
            "success": False,
            "error": f"Failed to delete token: {result.stderr}"
        }), 500

    # Clear from config.json
    config_data = load_config()
    if config_data.get('error'):
        return jsonify({
            "success": False,
            "error": "Token deleted but failed to update config: " + config_data.get('message', '')
        }), 500

    config_data['proxmox_api_token_id'] = ''
    config_data['proxmox_api_token_secret'] = ''

    if not save_config(config_data):
        return jsonify({
            "success": False,
            "error": "Token deleted but failed to save config"
        }), 500

    return jsonify({
        "success": True,
        "message": "Token deleted successfully"
    })


@system_bp.route("/api/logs/download", methods=["GET"])
@api_route
def download_logs():
    """Download service logs"""
    service = request.args.get('service', 'proxmox-balance')

    # Validate service name
    valid_services = list(SERVICE_UNITS)
    if service not in valid_services:
        return jsonify({
            "success": False,
            "error": f"Invalid service. Must be one of: {', '.join(valid_services)}"
        }), 400

    # Get logs using journalctl
    try:
        result = subprocess.run(
            ['/bin/journalctl', '-u', f'{service}.service', '-n', '1000', '--no-pager'],
            capture_output=True,
            text=True,
            timeout=10
        )
    except subprocess.TimeoutExpired:
        return jsonify({
            "success": False,
            "error": "Log retrieval timed out"
        }), 500

    if result.returncode != 0:
        return jsonify({
            "success": False,
            "error": f"Failed to retrieve logs: {result.stderr}"
        }), 500

    # Create a temporary file with the logs
    import tempfile
    import io

    log_content = result.stdout
    log_bytes = io.BytesIO(log_content.encode('utf-8'))

    # Generate filename with timestamp
    timestamp = datetime.now().strftime('%Y%m%d_%H%M%S')
    filename = f"{service}_{timestamp}.log"

    return send_file(
        log_bytes,
        mimetype='text/plain',
        as_attachment=True,
        download_name=filename
    )


# Fixed set of ProxBalance units the System page reports on. Requests name a
# key of this dict; the value is never built from user input.
SERVICE_UNITS = {
    'proxmox-balance': {'timer': False},
    'proxmox-collector': {'timer': True},
    'proxmox-balance-automigrate': {'timer': True},
    'proxmox-balance-recommendations': {'timer': True},
}
# Timer-driven units that "Run now" may start (the API restarts via restart-service).
RUNNABLE_UNITS = ('proxmox-collector', 'proxmox-balance-automigrate', 'proxmox-balance-recommendations')
_SYSTEMCTL = '/usr/bin/systemctl' if os.path.exists('/usr/bin/systemctl') else '/bin/systemctl'


def _usec_to_iso(value) -> Optional[str]:
    """systemd microseconds since epoch -> UTC ISO string (None for 0/missing)."""
    try:
        usec = int(value)
    except (TypeError, ValueError):
        return None
    if usec <= 0:
        return None
    from datetime import timezone
    return datetime.fromtimestamp(usec / 1e6, timezone.utc).isoformat()


def _unix_to_iso(value: str) -> Optional[str]:
    """'@1791703872' (systemctl show --timestamp=unix) -> UTC ISO string."""
    if not value or not value.startswith('@'):
        return None
    try:
        return _usec_to_iso(int(value[1:]) * 1_000_000)
    except ValueError:
        return None


def _systemctl_show(units: list, props: str) -> dict:
    """Parse `systemctl show` for several units into {Id: {prop: value}}."""
    result = subprocess.run(
        [_SYSTEMCTL, 'show', '--timestamp=unix', '-p', props, *units],
        capture_output=True, text=True, timeout=10,
    )
    out, cur = {}, {}
    for line in (result.stdout + '\n').splitlines():
        if not line.strip():
            if cur.get('Id'):
                out[cur['Id']] = cur
            cur = {}
            continue
        key, _, value = line.partition('=')
        cur[key] = value
    return out


def next_from_timer_list(raw: str, unit: str) -> Optional[str]:
    """Next start of `unit` from `systemctl list-timers --output=json` text.

    Args:
        raw: JSON text from list-timers.
        unit: timer unit name, e.g. 'proxmox-balance-automigrate.timer'.

    Returns:
        UTC ISO time, or None when the timer is absent, idle or unparsable.
    """
    try:
        rows = json.loads(raw or '[]')
    except ValueError:
        return None
    for t in rows if isinstance(rows, list) else []:
        if isinstance(t, dict) and t.get('unit') == unit:
            return _usec_to_iso(t.get('next'))
    return None


def timer_next_run(unit: str) -> Optional[str]:
    """When systemd will next start `unit`, or None if that can't be read."""
    if not os.path.exists(_SYSTEMCTL):
        return None
    try:
        lt = subprocess.run([_SYSTEMCTL, 'list-timers', '--all', '--output=json'],
                            capture_output=True, text=True, timeout=10)
    except (subprocess.SubprocessError, OSError):
        return None
    return next_from_timer_list(lt.stdout, unit)


def services_snapshot() -> dict:
    """State of each ProxBalance service and timer, keyed by unit name.

    Per unit: active state, result of the last run (success/failed), when
    the last run started and finished and, for timer-driven units, when the
    next run is due. Times are UTC ISO-8601 or null. Read-only.

    Raises:
        RuntimeError: systemctl is not available on this host.
    """
    if not os.path.exists(_SYSTEMCTL):
        raise RuntimeError("systemctl is not available here")

    names = list(SERVICE_UNITS)
    svc = _systemctl_show(
        [f'{n}.service' for n in names],
        'Id,ActiveState,SubState,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp,ActiveEnterTimestamp',
    )
    timers = {}
    try:
        lt = subprocess.run(
            [_SYSTEMCTL, 'list-timers', '--all', '--output=json'],
            capture_output=True, text=True, timeout=10,
        )
        for t in json.loads(lt.stdout or '[]'):
            timers[t.get('unit')] = t
    except (ValueError, subprocess.SubprocessError, OSError):
        pass
    timer_state = _systemctl_show([f'{n}.timer' for n in names if SERVICE_UNITS[n]['timer']], 'Id,ActiveState')

    services = {}
    for name in names:
        s = svc.get(f'{name}.service', {})
        active = s.get('ActiveState') or 'unknown'
        result = s.get('Result') or None
        entry = {
            "active_state": active,
            "sub_state": s.get('SubState') or None,
            "result": 'running' if active in ('active', 'activating') and SERVICE_UNITS[name]['timer']
                      else ('success' if result == 'success' else ('failed' if result else None)),
            "exit_status": s.get('ExecMainStatus') or None,
            "last_start": _unix_to_iso(s.get('ExecMainStartTimestamp', '')),
            "last_end": _unix_to_iso(s.get('ExecMainExitTimestamp', '')),
            "since": _unix_to_iso(s.get('ActiveEnterTimestamp', '')),
            "timer": None,
        }
        if SERVICE_UNITS[name]['timer']:
            t = timers.get(f'{name}.timer', {})
            entry["timer"] = {
                "active": timer_state.get(f'{name}.timer', {}).get('ActiveState') == 'active',
                "next": _usec_to_iso(t.get('next')),
                "last_trigger": _usec_to_iso(t.get('last')),
            }
        services[name] = entry
    return services


@system_bp.route("/api/system/services", methods=["GET"])
@api_route
def services_status():
    """State of each ProxBalance service and timer (see services_snapshot)."""
    try:
        services = services_snapshot()
    except RuntimeError as e:
        return jsonify({"success": False, "error": str(e)}), 503
    return jsonify({"success": True, "services": services})


@system_bp.route("/api/system/run-service", methods=["POST"])
@api_route
def run_service_now():
    """Start one run of a timer-driven unit now, without waiting for it."""
    data = request.get_json(silent=True) or {}
    service = data.get('service')
    if service not in RUNNABLE_UNITS:
        return jsonify({
            "success": False,
            "error": f"Invalid service. Must be one of: {', '.join(RUNNABLE_UNITS)}"
        }), 400
    result = subprocess.run(
        [_SYSTEMCTL, 'start', '--no-block', f'{service}.service'],
        capture_output=True, text=True, timeout=10,
    )
    if result.returncode != 0:
        return jsonify({"success": False, "error": (result.stderr or 'systemctl failed').strip()[:300]}), 500
    from proxbalance import audit_log
    action = 'automation.run_now' if service == 'proxmox-balance-automigrate' else 'service.run'
    audit_log.record(action, f"Run now: {service}", source='user', subject=service)
    return jsonify({"success": True, "message": f"{service} started"})
