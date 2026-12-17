
CREATE TABLE IF NOT EXISTS claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    day_key TEXT NOT NULL,
    uid TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'processing',
    created_at TEXT NOT NULL,
    UNIQUE(day_key, uid)
);

CREATE INDEX IF NOT EXISTS idx_claims_day_status
ON claims(day_key, status);

CREATE TABLE IF NOT EXISTS device_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    day_key TEXT NOT NULL,
    device_id TEXT NOT NULL,
    uid TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(day_key, device_id)
);

CREATE INDEX IF NOT EXISTS idx_device_claims_day
ON device_claims(day_key);
