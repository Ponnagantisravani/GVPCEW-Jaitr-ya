CREATE TABLE IF NOT EXISTS assignment_sheet_permissions (
 user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 can_edit_assignment_sheet boolean NOT NULL DEFAULT false,
 updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO assignment_sheet_permissions(user_id,can_edit_assignment_sheet)
 SELECT user_id,true FROM user_roles WHERE role='academic_coordinator'
 ON CONFLICT(user_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS coordinator_assignment_sheets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 department_id uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 program text NOT NULL DEFAULT 'B.Tech', academic_year text NOT NULL,
 version integer NOT NULL DEFAULT 1, data jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_by uuid REFERENCES users(id) ON DELETE SET NULL,
 updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(department_id,program,academic_year)
);
CREATE TABLE IF NOT EXISTS assignment_sheet_audit_log (
 id bigserial PRIMARY KEY, sheet_id uuid NOT NULL REFERENCES coordinator_assignment_sheets(id) ON DELETE CASCADE,
 user_id uuid REFERENCES users(id) ON DELETE SET NULL, action text NOT NULL,
 old_value jsonb, new_value jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
