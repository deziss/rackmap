-- One backup job names a SET of source paths, because that is what a selection
-- in the Files browser is: several directories in one named, scheduled, rotated
-- archive. `sourcePath` is retained (and kept in sync with sourcePaths[0]) for
-- one release so that any reader predating this change still sees a path.
ALTER TABLE "file_backup_job" ADD COLUMN "sourcePaths" JSONB;

-- Existing jobs are single-path; the legacy column becomes the one-element set.
UPDATE "file_backup_job" SET "sourcePaths" = jsonb_build_array("sourcePath");

ALTER TABLE "file_backup_job" ALTER COLUMN "sourcePaths" SET DEFAULT '[]'::jsonb;
ALTER TABLE "file_backup_job" ALTER COLUMN "sourcePaths" SET NOT NULL;

-- A run that finished `partial` because a selected path was gone carries no
-- error text, so the reason has to live on the run row; these notes used to
-- reach only the audit record.
ALTER TABLE "file_backup_run" ADD COLUMN "notes" JSONB NOT NULL DEFAULT '[]';
