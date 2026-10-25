# Architecture Notes

## Consistency boundaries

`DriveCatalog` is the owner of logical file state, reservations, account/bucket metadata, shares and audit records. `JobCoordinator` owns durable execution checkpoints. They coordinate with internal Worker service bindings, but their SQLite transactions are independent. Never describe a multi-DO + R2 operation as a single ACID transaction.

## File lifecycle

`reserved -> uploading -> verifying -> ready` for uploads. Failed uploads retain the session and reservation until retry or explicit abort. Migration reserves the target, persists a stable destination key, writes a new physical object, verifies the target length, commits the new file mapping in Catalog, and only then attempts source cleanup. Deletion claims the file as `deleting` before deleting the R2 object; repeat DELETE calls can safely finish a delete interrupted between R2 and SQLite. Source cleanup accounting is de-duplicated by the migration job ID.

## Retry model

Durable Object alarms may run again after a crash. Operations should therefore be repeatable. Migration first persists the stable destination key, then checks both the catalog mapping and the actual target object before attempting multipart completion again. This covers a restart after `CompleteMultipartUpload` succeeds but before the catalog commit is recorded. A post-commit cleanup failure remains `cleanup_pending`; it must not roll the logical file back to an object which might already have been deleted.

## Non-goals for the first implementation

- Atomic transactions spanning R2 and multiple Durable Objects.
- Automatic import of every object in legacy buckets.
- Content-level redundancy/erasure coding or regional disaster recovery.
- Immediate revocation of a previously issued presigned URL.
