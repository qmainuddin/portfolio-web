-- Overseas visitor logs and admin access logs (run once in the Supabase SQL editor).
-- The server writes with the secret/service key, which bypasses RLS. RLS is enabled with
-- no public policies, so the publishable/anon key cannot read these tables.

CREATE TABLE IF NOT EXISTS public.visitors (
  visitor_id      text PRIMARY KEY,
  country_code    text,
  country         text,
  city            text,
  ip              text,
  first_seen_at   timestamptz NOT NULL,
  last_signal_at  timestamptz NOT NULL,
  last_activity   text,
  data            jsonb NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS visitors_last_signal_idx ON public.visitors (last_signal_at DESC);

CREATE TABLE IF NOT EXISTS public.visitor_events (
  id          bigserial PRIMARY KEY,
  visitor_id  text NOT NULL,
  tab_id      text,
  at          timestamptz NOT NULL,
  text        text NOT NULL
);
CREATE INDEX IF NOT EXISTS visitor_events_visitor_idx ON public.visitor_events (visitor_id, at);

CREATE TABLE IF NOT EXISTS public.visitor_emails (
  id             bigserial PRIMARY KEY,
  kind           text NOT NULL,
  sent_at        timestamptz NOT NULL DEFAULT now(),
  subject        text,
  visitor_count  int,
  ok             boolean
);

CREATE TABLE IF NOT EXISTS public.admin_access (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  kind        text NOT NULL,
  ip          text,
  location    text,
  user_agent  text,
  details     jsonb
);
CREATE INDEX IF NOT EXISTS admin_access_at_idx ON public.admin_access (at DESC);

ALTER TABLE public.visitors       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.visitor_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.visitor_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_access   ENABLE ROW LEVEL SECURITY;
