import sys

from flask import Blueprint, jsonify, request

from proxbalance.config_manager import load_config, get_proxmox_client, DISK_PREFIXES
from proxbalance.pve_client import PVE_SLOW_READ_TIMEOUT, PVE_WRITE_TIMEOUT
from proxbalance.error_handlers import api_route
from proxbalance.evacuation import _read_session, evacuate_node as plan_evacuation

evacuation_bp = Blueprint("evacuation", __name__)


@evacuation_bp.route("/api/nodes/evacuate/status/<session_id>", methods=["GET"])
def get_evacuation_status(session_id):
    """Get the status of an ongoing evacuation"""
    session = _read_session(session_id)
    if not session:
        return jsonify({"success": False, "error": "Session not found"}), 404

    # Return session data
    return jsonify({
        "success": True,
        "session_id": session_id,
        "status": session.get("status"),
        "progress": session.get("progress", {}),
        "results": session.get("results", []),
        "error": session.get("error"),
        "completed": session.get("completed", False)
    })

@evacuation_bp.route("/api/nodes/<node>/storage", methods=["GET"])
@api_route
def get_node_storage(node):
    """Get all available storage on a specific node"""
    config = load_config()
    if isinstance(config, dict) and config.get("error"):
        return jsonify({"success": False, "error": config.get("message", "Config error")}), 500

    try:
        # Storage status waits on every backend of the node: slow read.
        proxmox = get_proxmox_client(config, timeout=PVE_SLOW_READ_TIMEOUT)
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 500

    # Get all storage for the node
    storage_list = proxmox.nodes(node).storage.get()

    # Filter for storage that is enabled and available
    available_storage = []
    for storage in storage_list:
        storage_id = storage.get('storage')
        enabled = storage.get('enabled', 1)
        active = storage.get('active', 0)

        # Only include enabled and active storage
        if enabled and active:
            available_storage.append({
                'storage': storage_id,
                'type': storage.get('type'),
                'content': storage.get('content', '').split(','),
                'available': storage.get('avail', 0),
                'used': storage.get('used', 0),
                'total': storage.get('total', 0),
                'shared': storage.get('shared', 0)
            })

    return jsonify({
        "success": True,
        "node": node,
        "storage": available_storage
    })

@evacuation_bp.route("/api/storage/verify", methods=["POST"])
@api_route
def verify_storage_availability():
    """Verify that storage volumes are available on target nodes

    Request body:
    {
        "source_node": "cygnus",
        "target_nodes": ["draco", "lyra"],
        "guests": [100, 101, 102]
    }
    """
    data = request.get_json()
    source_node = data.get('source_node')
    target_nodes = data.get('target_nodes', [])
    guest_vmids = data.get('guests', [])

    if not source_node or not target_nodes:
        return jsonify({"success": False, "error": "Missing required parameters"}), 400

    config = load_config()
    if isinstance(config, dict) and config.get("error"):
        return jsonify({"success": False, "error": config.get("message", "Config error")}), 500

    try:
        proxmox = get_proxmox_client(config, timeout=PVE_SLOW_READ_TIMEOUT)
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 500

    # Get storage info for all target nodes
    target_storage_map = {}
    for target_node in target_nodes:
        try:
            storage_list = proxmox.nodes(target_node).storage.get()
            # Create set of available storage IDs
            available = set()
            for storage in storage_list:
                if storage.get('enabled', 1) and storage.get('active', 0):
                    available.add(storage.get('storage'))
            target_storage_map[target_node] = available
        except Exception as e:
            print(f"Error getting storage for {target_node}: {e}", file=sys.stderr)
            target_storage_map[target_node] = set()

    # Check each guest's storage requirements
    guest_storage_info = []
    for vmid in guest_vmids:
        try:
            # Try to get guest config (qemu or lxc)
            guest_config = None
            guest_type = None
            try:
                guest_config = proxmox.nodes(source_node).qemu(vmid).config.get()
                guest_type = "qemu"
            except Exception:
                try:
                    guest_config = proxmox.nodes(source_node).lxc(vmid).config.get()
                    guest_type = "lxc"
                except Exception:
                    guest_storage_info.append({
                        "vmid": vmid,
                        "type": "unknown",
                        "storage_volumes": [],
                        "compatible_targets": [],
                        "incompatible_targets": target_nodes,
                        "error": "Cannot determine guest type"
                    })
                    continue

            # Extract storage from config
            storage_volumes = set()

            # Check all config keys for storage references
            for key, value in guest_config.items():
                # Disk keys like scsi0, ide0, virtio0, mp0, rootfs
                if key.startswith(DISK_PREFIXES):
                    # Value format is typically "storage:vm-disk-id" or "storage:subvol-id"
                    if isinstance(value, str) and ':' in value:
                        storage_id = value.split(':')[0]
                        storage_volumes.add(storage_id)

            # Find which targets have all required storage
            compatible_targets = []
            incompatible_targets = []

            for target_node in target_nodes:
                target_storage = target_storage_map.get(target_node, set())
                missing_storage = storage_volumes - target_storage

                if not missing_storage:
                    compatible_targets.append(target_node)
                else:
                    incompatible_targets.append({
                        "node": target_node,
                        "missing_storage": list(missing_storage)
                    })

            guest_storage_info.append({
                "vmid": vmid,
                "type": guest_type,
                "storage_volumes": list(storage_volumes),
                "compatible_targets": compatible_targets,
                "incompatible_targets": incompatible_targets
            })

        except Exception as e:
            guest_storage_info.append({
                "vmid": vmid,
                "type": "unknown",
                "storage_volumes": [],
                "compatible_targets": [],
                "incompatible_targets": target_nodes,
                "error": str(e)
            })

    return jsonify({
        "success": True,
        "source_node": source_node,
        "target_storage": {node: list(storage) for node, storage in target_storage_map.items()},
        "guests": guest_storage_info
    })

@evacuation_bp.route("/api/nodes/evacuate", methods=["POST"])
@api_route
def evacuate_node():
    """Plan (or, with confirm, start) the evacuation of every guest on a node.

    The plan comes from proxbalance.evacuation.evacuate_node, so it applies the
    same storage, live-move and Proxmox HA rule checks as the execution.
    """
    data = request.json or {}
    source_node = data.get("node")
    if not source_node:
        return jsonify({"success": False, "error": "Missing node parameter"}), 400

    # Write timeout: this client also sends the migrate POSTs, whose lost
    # answers are ambiguous (see pve_client.submit_migration).
    config = load_config()
    try:
        proxmox = get_proxmox_client(config, timeout=PVE_WRITE_TIMEOUT)
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 500

    target_node = data.get("target_node")  # Optional: force all migrations to one node
    result, status = plan_evacuation(
        proxmox, source_node,
        maintenance_nodes=data.get("maintenance_nodes", []),
        confirm=data.get("confirm", False),
        guest_actions=data.get("guest_actions", {}),  # vmid -> migrate/ignore/poweroff
        target_node=target_node,
        guest_targets=data.get("guest_targets", {}),  # vmid -> per-guest target
    )
    if status == 200 and result.get("session_id"):
        from proxbalance import audit_log
        total = result.get("total_guests", 0)
        audit_log.record("evacuation.start", f"Evacuation of {source_node} started ({total} guests)",
                         source="user", subject=source_node,
                         details={"session_id": result["session_id"], "guests": total, "target_node": target_node})
    return jsonify(result), status
