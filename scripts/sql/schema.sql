PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS departments (
  DepartmentID TEXT PRIMARY KEY,
  DepartmentName TEXT NOT NULL,
  HeadName TEXT,
  ParentDepartment TEXT,
  HeadId TEXT,
  mobile TEXT,
  email TEXT,
  user_id TEXT,
  password_hash TEXT
);

CREATE TABLE IF NOT EXISTS employees (
  employee_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  department_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','resigned')),
  resignation_date TEXT,
  role TEXT NOT NULL DEFAULT 'employee' CHECK (role IN ('employee','head','admin')),
  password_hash TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_employees_status ON employees(status);

CREATE TABLE IF NOT EXISTS id_aliases (
  raw_id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  note TEXT
);

CREATE TABLE IF NOT EXISTS raw_punches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id TEXT NOT NULL,
  name TEXT,
  date_time TEXT NOT NULL,
  ist_date TEXT NOT NULL,
  event_type TEXT,
  verify_mode TEXT,
  device_name TEXT,
  source_row INTEGER
);
CREATE INDEX IF NOT EXISTS idx_punches_emp_time ON raw_punches(employee_id, date_time);
CREATE INDEX IF NOT EXISTS idx_punches_date_emp ON raw_punches(ist_date, employee_id);

CREATE TABLE IF NOT EXISTS daily_attendance (
  employee_id TEXT NOT NULL,
  work_date TEXT NOT NULL,
  first_in TEXT,
  last_out TEXT,
  worked_minutes INTEGER DEFAULT 0,
  break_minutes INTEGER DEFAULT 0,
  status TEXT,
  late_by_minutes INTEGER DEFAULT 0,
  late_minutes INTEGER DEFAULT 0,
  early_minutes INTEGER DEFAULT 0,
  ot_minutes INTEGER DEFAULT 0,
  ot_eligible INTEGER DEFAULT 0,
  flags_json TEXT DEFAULT '[]',
  confidence TEXT,
  needs_review INTEGER DEFAULT 0,
  is_confirmed INTEGER DEFAULT 0,
  pairs_json TEXT DEFAULT '[]',
  suggestion_json TEXT,
  raw_punch_count INTEGER DEFAULT 0,
  PRIMARY KEY (employee_id, work_date)
);
CREATE INDEX IF NOT EXISTS idx_daily_emp_date ON daily_attendance(employee_id, work_date);

CREATE TABLE IF NOT EXISTS punch_corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id TEXT NOT NULL,
  work_date TEXT NOT NULL,
  action TEXT NOT NULL,
  resolved_pairs_json TEXT NOT NULL,
  reason TEXT,
  resolved_by TEXT,
  resolved_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS overtime_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id TEXT NOT NULL,
  work_date TEXT NOT NULL,
  ot_minutes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending','approved','rejected')),
  requested_at TEXT,
  approved_by TEXT,
  approved_at TEXT,
  remark TEXT,
  UNIQUE (employee_id, work_date)
);
CREATE INDEX IF NOT EXISTS idx_ot_status ON overtime_requests(employee_id, status);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT,
  action TEXT,
  target TEXT,
  details_json TEXT,
  at TEXT DEFAULT CURRENT_TIMESTAMP
);
