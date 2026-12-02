# Known API bugs

Found 2026-10-04 while wiring ProxBalance into the Homelab Atlas (which reads
these endpoints and currently works around both). Checked against `main` at
`3d0cdfe` (v2.13.1-1). Both are read-path bugs: nothing is stored wrongly, and
fixing them changes only what the endpoints return.

---

## 1. `GET /api/automigrate/history?type=migrations&limit=N` returns the oldest migrations

**Where:** `proxbalance/routes/automation.py:612`

```python
# Limit results (get most recent)
migrations = migrations[-limit:]
```

**Why it is wrong:** the list comes from `migration_db.get_all_migrations()`
(`proxbalance/migration_db.py:87`), which selects
`ORDER BY timestamp DESC` — newest first. Taking the *last* `limit` items of a
newest-first list keeps the oldest ones. The comment says "most recent"; the
code does the opposite. (The slice was written for the old
`migration_history.json`, which was stored oldest first; the SQLite migration
reversed the order and the slice was not updated.)

**Reproduce:**

```bash
curl -s 'http://proxbalance.lan/api/automigrate/history?type=migrations&limit=3' \
  | jq -r '.migrations[] | "\(.timestamp) \(.name)"'
# 2025-10-26T00:13:30… metube
# 2025-10-26T00:08:24… flaresolverr
# 2025-10-25T23:58:50… homepage
```

Expected: the three newest migrations (2026-09-28 zata, 2026-09-29 palmr, …).

**Who it hits:** any caller with `limit` below the number of stored
migrations (1,530 today). The UI's Automation tab asks for `limit=2000`
(`src/hooks/useAutomation.js:80`), so it currently receives everything and is
unaffected — but once history passes 2,000 rows, `get_all_migrations(2000)`
returns the newest 2,000 and the slice still returns all of them, so the UI
stays correct only by accident of the two limits matching.

**Fix:**

```python
migrations = migrations[:limit]
```

The `runs` branch of the same handler already does this correctly
(`runs = runs[:limit]`, "already in newest-first order").

---

## 2. `GET /api/migrate/outcomes?vmid=N` never matches anything

**Where:** `proxbalance/routes/migrations.py:238-245`

```python
vmid_filter = request.args.get("vmid", type=int)
...
outcomes = [o for o in outcomes if o.get("vmid") == vmid_filter]
```

**Why it is wrong:** `migration_outcomes.vmid` is declared `TEXT`
(`proxbalance/db.py:177`), and `_row_to_outcome()`
(`proxbalance/outcomes.py:59`) passes it through unconverted, so every
outcome's `vmid` is a string such as `"240"`. The filter value is parsed as an
`int`, and `"240" == 240` is always false in Python.

**Reproduce:**

```bash
curl -s 'http://proxbalance.lan/api/migrate/outcomes?limit=100' \
  | jq '[.outcomes[] | select(.vmid == "240")] | length'      # 1 (or more)
curl -s 'http://proxbalance.lan/api/migrate/outcomes?vmid=240' | jq .total   # 0
```

**Fix** (either is enough; the first is the smallest):

```python
outcomes = [o for o in outcomes if str(o.get("vmid")) == str(vmid_filter)]
```

or convert in `_row_to_outcome()` so every consumer gets an `int`:

```python
"vmid": int(row["vmid"]) if row["vmid"] is not None else None,
```

The second is the better long-term fix, but check other readers of
`outcome["vmid"]` first (anything that compares it with a string key would
then need the same treatment).

**Minor, same handler:** `total` is computed *after* the limit
(`"total": len(outcomes)` on the already-sliced list), so it is the number
returned, not the number that matched. `automigrate/history` reports the
pre-limit count; this endpoint should do the same if `total` is meant to mean
the same thing.

---

## How the atlas copes today

`~/atlas/hla/proxbalance.py` reads recent moves from
`/api/automigrate/status` (`recent_migrations`) instead of the history
endpoint, and fetches all outcomes (`limit=500`) and filters by `str(vmid)`
itself. Both workarounds can stay after the fix; they are harmless.
