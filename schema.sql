CREATE TABLE IF NOT EXISTS people (
  id       TEXT PRIMARY KEY,          -- Telegram chat ID, the only thing stored about a person
  sent_day TEXT NOT NULL DEFAULT '',  -- last day a reminder went out, YYYY-MM-DD
  sent_at  INTEGER NOT NULL DEFAULT 0,
  done_day TEXT NOT NULL DEFAULT '',  -- last day they tapped the button
  pings    INTEGER NOT NULL DEFAULT 0
);
