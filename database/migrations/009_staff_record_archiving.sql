-- Add reversible archive metadata for staff order and repair-booking cleanup.
alter table public.orders
  add column if not exists is_archived boolean not null default false,
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references public.users(id) on delete set null;

alter table public.bookings
  add column if not exists is_archived boolean not null default false,
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references public.users(id) on delete set null;

create index if not exists orders_staff_archive_idx
  on public.orders (is_archived, created_at desc);

create index if not exists bookings_staff_archive_idx
  on public.bookings (is_archived, created_at desc);
