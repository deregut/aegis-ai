-- Folders
CREATE TABLE IF NOT EXISTS folders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL,
  parent_id uuid,
  path text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_folders_project ON folders(project_id);

-- Context compression
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS compressed_before integer NOT NULL DEFAULT 0;

-- Permission mode defaults
ALTER TABLE projects ALTER COLUMN permission_mode SET DEFAULT 'smart';
ALTER TABLE agents ALTER COLUMN permission_mode SET DEFAULT 'smart';
