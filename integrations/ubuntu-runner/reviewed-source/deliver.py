"""Consume root-only, exact source approvals from the Paperclip operator."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import stat
from uuid import uuid4
from uuid import UUID

ROOT = Path("/var/lib/paperclip-source")
CODE = Path(__file__).resolve().parent


def check(value, reason):
    if not value:
        raise ValueError(reason)


def identity(g):
    check(set(g) == set(("company project issue parent authorRun review leadComment "
                         "base head diff canonical verdictHash decisionHash issueVersion "
                         "parentVersion abbrev issueUpdated parentUpdated repository "
                         "runner action timeline").split()), "unexpected grant fields")
    for field in ("company", "project", "issue", "parent", "authorRun", "review", "leadComment"):
        check(str(UUID(g[field])) == g[field], field)
    for field in ("base", "head", "diff", "canonical", "timeline", "verdictHash", "decisionHash"):
        check(re.fullmatch("[0-9a-f]{40}" if field in ("base", "head") else "[0-9a-f]{64}",
                           g[field]), field)
    for field in ("issueVersion", "parentVersion", "abbrev"):
        check(type(g[field]) is int and g[field] >= 0, field)
    check(4 <= g["abbrev"] <= 40 and g["base"] != g["head"], "scope")
    check(re.fullmatch("task-repo-[0-9a-f]{24}", g["repository"]), "repository")
    for field in ("issueUpdated", "parentUpdated"):
        check(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:.]+[+]00", g[field]), field)
    check(g["action"] == "stage-only", "unsupported action")
    scope = [g[k] for k in ("company", "project", "issue", "repository", "base", "head", "diff")]
    return hashlib.sha256(json.dumps(scope).encode()).hexdigest()


def verify(g, database):
    # Values are canonical UUIDs, hex digests and integers validated by identity.
    identity(g)
    query = f"""
    begin read only;
    select distinct 1 from issues i
    join issue_relations link on link.issue_id=i.id and link.type='blocks'
    join issues p on p.id=link.related_issue_id and p.company_id=i.company_id
    join heartbeat_runs a on a.issue_id=i.id and a.agent_id=i.assignee_agent_id
    join issue_thread_interactions t on t.issue_id=p.id and t.company_id=p.company_id
    join heartbeat_runs r on r.id=t.resolved_by_run_id and r.issue_id=p.id
    join issue_comments c on c.issue_id=p.id and c.author_agent_id=p.assignee_agent_id
    where i.company_id='{g["company"]}' and i.project_id='{g["project"]}'
    and i.id='{g["issue"]}' and p.id='{g["parent"]}'
    and i.status_version={g["issueVersion"]} and p.status_version={g["parentVersion"]}
    and i.status='blocked' and p.status='blocked' and i.hidden_at is null and p.hidden_at is null
    and i.updated_at='{g["issueUpdated"]}' and p.updated_at='{g["parentUpdated"]}'
    and i.execution_run_id is null and p.execution_run_id is null
    and a.id='{g["authorRun"]}' and a.status='succeeded' and r.status='succeeded'
    and p.assignee_agent_id not in (a.agent_id,r.agent_id)
    and encode(sha256(convert_to(jsonb_build_array(
 (select jsonb_agg(jsonb_build_array(c.id,c.deleted_at,c.body) order by c.id) from issue_comments c where c.issue_id in (i.id,p.id)),
 (select jsonb_agg(jsonb_build_array(t.id,t.status,t.result,t.updated_at) order by t.id) from issue_thread_interactions t where t.issue_id in (i.id,p.id))
)::text,'UTF8')),'hex')='{g["timeline"]}'
    and t.id='{g["review"]}' and t.status='answered' and t.addressee_agent_id=r.agent_id
    and r.agent_id=t.resolved_by_agent_id and r.agent_id<>a.agent_id
    and c.id='{g["leadComment"]}' and c.deleted_at is null and c.created_at>=t.resolved_at
    and encode(sha256(convert_to(t.result::text,'UTF8')),'hex')='{g["verdictHash"]}'
    and encode(sha256(convert_to(c.body,'UTF8')),'hex')='{g["decisionHash"]}';
    commit;"""
    answer = subprocess.check_output(["docker", "exec", "-i", database, "psql", "-XqAt",
                                     "-v", "ON_ERROR_STOP=1", "-U", "paperclip", "-d", "paperclip"],
                                     input=query.encode(), timeout=20)
    check(answer == b"1\n", "authority changed")


def deliver(g, key, policy):
    check(g["company"] == policy["company"] and g["runner"] == policy["runner"], "policy")
    project = policy["projects"][g["project"]]
    check(re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9._-]*", project), "workspace")
    verify(g, policy["database"])
    path = (f'/paperclip/instances/default/projects/{g["company"]}/{g["project"]}/{project}'
            f'/.paperclip/worktrees/task-{g["issue"]}/.paperclip-repositories/{g["repository"]}')
    export = ["docker", "exec", "-u", "node", policy["app"], "env", "-i", "PATH=/usr/bin:/bin",
              "timeout", "-k", "5", "275", "sh", "-c", (CODE / "export.sh").read_text(), "export", path, g["base"], g["head"], g["canonical"]]
    receive = ["incus", "exec", policy["runner"], "--", "systemd-run", "--quiet", "--wait",
               "--pipe", "--collect", "--uid=pcsource", "-p", "PrivateNetwork=yes",
               "-p", "NoNewPrivileges=yes", "-p", "ProtectSystem=strict",
               "-p", "ReadWritePaths=/var/lib/paperclip-reviewed", "-p", "PrivateTmp=yes",
               "-p", "RestrictAddressFamilies=AF_UNIX", "-p", "RestrictNamespaces=yes",
               "-p", "ProtectKernelTunables=yes", "-p", "ProtectKernelModules=yes",
               "-p", "ProtectKernelLogs=yes", "-p", "LockPersonality=yes",
               "-p", "MemoryDenyWriteExecute=yes", "-p", "ProtectHome=yes", "-p", "PrivateDevices=yes", "-p", "CapabilityBoundingSet=",
               "-p", "RestrictSUIDSGID=yes", "-p", "LimitFSIZE=2147483648",
               "-p", "MemoryMax=3G", "-p", "RuntimeMaxSec=420", "-p", "TasksMax=32",
               "/usr/bin/python3", "-IB", "/opt/paperclip-reviewed/receive.py",
               key, g["base"], g["head"], g["diff"], str(g["abbrev"]), g["canonical"]]
    with tempfile.TemporaryFile() as pack:
        subprocess.run(export, stdout=pack, check=True, timeout=300)
        check(0 < pack.tell() <= 1024**3, "pack size")
        pack.seek(0)
        verify(g, policy["database"])
        receipt = json.loads(subprocess.check_output(receive, stdin=pack, timeout=445))
    check(all(receipt[k] == v for k, v in dict(key=key, base=g["base"], head=g["head"],
                                              diff=g["diff"], canonical=g["canonical"]).items()), "receipt mismatch")
    verify(g, policy["database"])
    return receipt


def sync(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def consume(root, event, send):
    try:
        info = event.lstat()
        check(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
              and not info.st_mode & 0o077 and info.st_size <= 16384, "unsafe entry")
        with os.fdopen(os.open(event, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
            check(os.path.samestat(info, os.fstat(source.fileno())), "changed event")
            raw = source.read()
            os.fsync(source.fileno())
    except FileNotFoundError:
        return
    except (ValueError, OSError):
        event.rename(root / "events" / ("invalid-" + uuid4().hex))
        return
    audit = root / "events" / hashlib.sha256(raw).hexdigest()
    if (audit / "request").exists():
        event.unlink()
        return
    audit.mkdir(exist_ok=True)
    sync(audit.parent)
    event.rename(audit / "request")
    sync(audit)
    sync(event.parent)
    try:
        g = json.loads(raw)
        key = identity(g)
        job = root / "jobs" / key
        if job.exists():
            (audit / "duplicate").write_text(key)
            return
        job.mkdir()
        (job / "event").write_text(audit.name)
        sync(job / "event")
        sync(job)
        sync(job.parent)
        receipt = send(g, key)
        (job / "pending").write_text(json.dumps(receipt))
        sync(job / "pending")
        sync(job)
        (job / "pending").rename(job / "staged")
        sync(job)
    except Exception as error:
        (audit / "hold").write_text(type(error).__name__ + ": " + str(error)[:300])


if __name__ == "__main__":
    for folder in ("inbox", "events", "jobs"):
        info = (ROOT / folder).lstat()
        check(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o077,
              "operator directory required")
    config = ROOT / "policy.json"
    info = config.lstat()
    check(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o077, "policy owner")
    policy = json.loads(config.read_text())
    for field in ("app", "runner", "database"):
        check(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", policy[field]), "invalid target")
    for event in sorted((ROOT / "inbox").iterdir())[:1]:
        consume(ROOT, event, lambda g, key: deliver(g, key, policy))
