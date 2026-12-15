/*
FNXC:CrossRepoProvisioning 2026-12-13-06:55 (RUFU-847):
A card whose code lives in a repository other than the board project's own checkout records the
absolute target repository path here so provisioning anchors its worktree/branch there instead of
the project root (STAS-259: the lane was provisioned in the wrong repository and the card could
never run). Additive and idempotent (`ADD COLUMN IF NOT EXISTS`), nullable, no backfill — rows that
never declared a target keep today's behavior byte-for-byte. The branch's original migration slot
0092 was shipped on main by other cards through 0102, so this line re-issues at the next free slot.

The `project.tasks` relation may not exist in a hand-built upgrade fixture; the applier probe only
reads "present" when the 0104 marker already exists, so the SQL-side `to_regclass` guard (the
migration 0101 idiom) keeps those fixtures answering "nothing to drift" instead of raising 42P01.
A normal startup applies this file after the baseline, when the table exists, so the guard skips
nothing real.
*/
DO $$
BEGIN
  IF to_regclass('project.tasks') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE project.tasks ADD COLUMN IF NOT EXISTS target_repository text;
END
$$;