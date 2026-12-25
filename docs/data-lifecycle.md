# Data lifecycle: export and account deletion

Tested in `LifecycleTest` (Java) and `lifecycle.test.jsx` (web).

## Delete an account

`POST /api/v1/auth/delete-account` with `{"password": "..."}`, or **your name in the top bar → Delete account**.
Everything happens in one transaction. It is refused while the person is the only owner of a workspace that
other people use (409 `OWNS_SHARED_WORKSPACES`, with the list), so no team ends up without an owner.

| Data | What happens |
| --- | --- |
| Name, email, password hash | Overwritten. The row stays as "Deleted user" with an address under `.invalid` |
| Sessions | Deleted. Open sockets close with code 4401, old cookies get 401, and an open notification stream ends within 15 seconds |
| Workspaces where the person is the only member | Deleted with sheets, history, comments and audit events |
| Comments, in every workspace, also ones left long ago | Text replaced by "(deleted)" |
| Other people's notifications that quote those comments or mention the name | Deleted |
| Search chunks and vectors of the workspaces concerned | Deleted, then rebuilt by the indexer without the name and the text |
| Task suggestions of the assistant made by or naming the person | Deleted |
| Own notifications, preferences, memberships, invitations to the address | Deleted |
| Audit events by or about the person | Kept, because they are evidence for the team. IP address and email are removed |
| Sheets and revisions in shared workspaces | **Kept.** They belong to the team; the author shows as "Deleted user" |

**Why a placeholder and not `DELETE FROM users`.** Revisions are immutable (a database trigger refuses changes)
and name their author. Deleting the row would delete other people's history or require breaking that rule.

The test searches every column of every table for the name, the email and the comment text, before (they must be
there) and after (they must be gone).

### What this does not cover

- **Text the person typed into a shared sheet**, including their own name, stays in the sheet and its revisions.
- **Backups** keep the data until they expire.
- **Redis** keeps the email in a rate-limit key until its window ends (60 seconds by default).
- **A comment sent in the same instant.** A request that passed its access check just before the deletion
  commits can still store one comment under the anonymous placeholder.
- **Text already sent to an external model** by the assistant is outside this system.
- There are **no retention jobs**: audit events, finished outbox events and expired sessions are kept.

This is a working deletion path, not a claim of GDPR compliance.

## Export a workspace

`GET /api/v1/workspaces/{id}/export`, or **Members → Download workspace**. Owners and admins only; other members
get 403 and outsiders the usual 404. At most 10 exports in 10 minutes per person. Each one writes the audit event
`workspace.exported`.

The file is JSON: `workspace`, `members` (with emails), `sheets` (current content, revision list, threads,
comments), `links`, and `complete: true` as the last field. A file without `complete` was cut off. It never
contains password hashes, sessions, invitation tokens or IP addresses.

- It is one consistent snapshot (`REPEATABLE READ`), written sheet by sheet.
- Live edits reach the stored content after a few seconds, so the newest typing can be missing.
- Old revisions are listed without their content.
- There is no import.
