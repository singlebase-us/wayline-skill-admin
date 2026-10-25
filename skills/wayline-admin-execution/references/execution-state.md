# Task execution state

`task-execution get` projects execution state onto the node refs of the current Task Graph version; pass `--version-id` to project it onto another version. Execution state itself is versionless and its rows are never deleted with a node, so a removed node reappears when its version is projected or restored. `task-execution update` changes one stable task node and requires its current `expected_lock_version`.

The input JSON object may contain one or more of these fields and no others:

| Field | Accepted value |
|---|---|
| `status` | `not_started`, `designing`, `implementing`, or `completed` |
| `priority` | `low`, `medium`, `high`, or `urgent` |
| `planned_start_at` | RFC3339 timestamp with an explicit offset, or `null` |
| `assignee_developer_profile_ids` | Up to 20 unique Developer Profile UUIDs |

Execution state is not part of `task-graph-version/v1`. Updating it must not edit titles, descriptions, estimates, graph nodes, or edges. It uses per-node optimistic concurrency and does not require an edit lease.

Node comments are execution-state collaboration. A created comment must carry the UUID of the Developer Profile that authors it; Admin identity is only the authenticated operator and is never the comment author.
