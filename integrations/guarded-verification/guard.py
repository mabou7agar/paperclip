"""Privileged monitor extension. Only operator-owned, immutable profile pins are trusted."""
from contextlib import closing
import hashlib
import json
import re
import sqlite3
from pathlib import Path
from uuid import UUID


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def query(p):
    for key in ("company", "project", "issue", "review", "revision", "document", "lead"):
        require(str(UUID(p[key])) == p[key], key)
    require(type(p["version"]) is int and p["version"] > 0, "status version")
    return """
    SELECT json_build_object('card',t.id,'sha',encode(sha256(convert_to(t.payload::text,'UTF8')),'hex'),
      'document',d.latest_body,'description',v.description,
      'votes',(SELECT json_agg(json_build_array(x.actor_agent_id,x.stage_type,x.body,x.outcome,h.status)
                ORDER BY x.created_at,x.id)
        FROM issue_execution_decisions x LEFT JOIN heartbeat_runs h ON h.id=x.created_by_run_id
          AND h.agent_id=x.actor_agent_id AND h.issue_id=v.id AND h.company_id=v.company_id
        WHERE x.issue_id=v.id AND x.company_id=v.company_id))
    FROM issues i JOIN issue_thread_interactions t ON t.issue_id=i.id AND t.company_id=i.company_id
    JOIN heartbeat_runs creator ON creator.id=t.source_run_id AND creator.status='succeeded'
      AND creator.agent_id=t.created_by_agent_id AND creator.issue_id=i.id
    JOIN issue_documents j ON j.issue_id=i.id AND j.company_id=i.company_id
      AND j.document_id='{document}' AND j.key=t.payload#>>'{{target,key}}'
    JOIN documents d ON d.id=j.document_id AND d.company_id=i.company_id
      AND d.latest_revision_id='{revision}' AND d.created_by_user_id IS NOT NULL
    JOIN issue_relations edge ON edge.related_issue_id=i.id AND edge.type='blocks'
    JOIN issues v ON v.id=edge.issue_id AND v.id='{review}' AND v.company_id=i.company_id
      AND v.project_id=i.project_id AND v.status='done' AND v.execution_state->>'status'='completed'
    WHERE i.status_version={version} AND i.id='{issue}' AND i.company_id='{company}' AND i.project_id='{project}'
      AND i.status='in_review' AND i.hidden_at IS NULL AND i.execution_run_id IS NULL
      AND i.assignee_agent_id='{lead}' AND t.created_by_agent_id=i.assignee_agent_id
      AND t.kind='request_confirmation' AND t.status='pending' AND t.dismissed_at IS NULL
      AND t.continuation_policy='wake_assignee' AND t.addressee_user_id IS NULL AND t.addressee_agent_id IS NULL
      AND t.payload#>>'{{target,type}}'='issue_document' AND t.payload#>>'{{target,issueId}}'=i.id::text
      AND t.payload#>>'{{target,documentId}}'=d.id::text AND t.payload#>>'{{target,revisionId}}'=d.latest_revision_id::text
      AND NOT EXISTS (SELECT FROM issue_thread_interactions b WHERE b.issue_id=i.id AND b.id<>t.id
                      AND b.status='pending' AND b.dismissed_at IS NULL)
      AND NOT EXISTS (SELECT FROM heartbeat_runs z WHERE z.issue_id=i.id AND z.status IN ('running','queued','scheduled_retry'))
      AND NOT EXISTS (SELECT FROM issue_recovery_actions a WHERE a.source_issue_id=i.id AND a.status IN ('active','escalated'))
      AND NOT EXISTS (SELECT FROM issue_relations e JOIN issues b ON b.id=e.issue_id WHERE e.related_issue_id=i.id
                      AND e.type='blocks' AND b.status NOT IN ('done','cancelled'))
    """.format(**p)


def verify(p, rows):
    require(len(rows) == 1, "no unique eligible confirmation")
    row = rows[0]
    require(row["sha"] == p["payload_sha256"], "unrecognized confirmation")
    candidate, digest = p["candidate"], p["diff"]
    require(re.fullmatch('[0-9a-f]{40}', candidate) and re.fullmatch('[0-9a-f]{64}', digest), "invalid pins")
    packet = row["document"]
    require(packet and packet in row["description"] and candidate in packet and digest in packet, "packet mismatch")
    require(packet.count('```diff\n') == 1, "ambiguous patch")
    delta, end, _ = packet.split('```diff\n')[1].partition('\n```')
    require(end and hashlib.sha256(delta.encode()).hexdigest() == digest, "changed patch")
    actors = p["actors"]
    require(len(set(actors)) == len(actors) == 3 and actors[1] == p["lead"], "independence")
    require(len(row["votes"] or []) == 3, "missing or superseded vote")
    for vote, actor, stage in zip(row["votes"], actors, ["review", "approval", "approval"]):
        who, kind, body, outcome, status = vote
        require(who == actor and kind == stage and outcome == "approved" and status == "succeeded"
                and candidate in body and digest in body, "unverified decision")
    return str(UUID(row["card"]))


def evaluate(p, ledger, db, preflight, accept, *, apply=False):
    require(p.get("enabled") is True and p["scope"] == "isolated-fake-only", "disabled or unsafe")
    require(p["failed_receipt"] and p["scenario"] and p["runner"], "missing failure")
    sql = query(p)
    key = json.dumps([p[k] for k in ("company","project","runner","candidate","app","scenario")])
    # One durable intent across duplicate cards, operators and lost responses.
    with closing(sqlite3.connect(Path(ledger), isolation_level=None)) as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS admissions(k TEXT PRIMARY KEY, card TEXT UNIQUE, receipt TEXT UNIQUE)")
        if conn.execute("SELECT 1 FROM admissions WHERE k=? OR receipt=?", (key, p["failed_receipt"])).fetchone():
            return "already reserved"
        card = verify(p, db(sql))
        if conn.execute("SELECT 1 FROM admissions WHERE card=?", (card,)).fetchone():
            return "already reserved"
        require(preflight(p) is True, "runner refused")
        require(card == verify(p, db(sql)), "card changed")
        if not apply:
            return "eligible"
        conn.execute("PRAGMA synchronous=FULL")
        inserted = conn.execute("INSERT OR IGNORE INTO admissions VALUES(?,?,?)", (key, card, p["failed_receipt"]))
        if inserted.rowcount != 1:
            return "already reserved"
        accept("POST", f"/api/issues/{p['issue']}/interactions/{card}/accept", {})
        return "submitted"
