-- The backend API reads booking status history when returning repair bookings.
-- Keep this table readable by the server-side service role only.
grant select on table public.booking_status_history to service_role;
