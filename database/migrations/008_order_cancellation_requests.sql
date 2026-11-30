-- Customer cancellation requests with admin-only approval.
begin;

create table if not exists public.order_cancellation_requests (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null constraint order_cancellation_requests_order_id_fkey references public.orders(id) on delete restrict,
  customer_id uuid not null constraint order_cancellation_requests_customer_id_fkey references public.users(id) on delete restrict,
  reason text not null check (char_length(trim(reason)) between 5 and 500),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  requested_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references public.users(id),
  admin_note text
);

create unique index if not exists order_cancellation_requests_one_pending_per_order
  on public.order_cancellation_requests(order_id)
  where status = 'pending';

create index if not exists order_cancellation_requests_status_requested_at_idx
  on public.order_cancellation_requests(status, requested_at);

alter table public.order_cancellation_requests enable row level security;
revoke all on public.order_cancellation_requests from anon, authenticated;
grant all on public.order_cancellation_requests to service_role;

create or replace function public.cancel_order(
  p_order_id uuid,
  p_actor_id uuid,
  p_actor_role text
)
returns void
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order public.orders%rowtype;
  v_current_role text;
begin
  select role into v_current_role
  from public.users
  where id = p_actor_id;

  if v_current_role is distinct from p_actor_role or p_actor_role <> 'admin' then
    raise exception 'FORBIDDEN';
  end if;

  select * into v_order
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'ORDER_NOT_FOUND';
  end if;

  if v_order.sales_channel <> 'online' or v_order.status not in ('paid', 'processing', 'ready') then
    raise exception 'INVALID_TRANSITION';
  end if;

  update public.products p
  set stock_qty = p.stock_qty + oi.quantity
  from public.order_items oi
  where oi.order_id = v_order.id
    and oi.product_id = p.id;

  update public.orders set status = 'cancelled' where id = v_order.id;

  insert into public.order_status_history(order_id, from_status, to_status, actor_id, actor_role)
  values (v_order.id, v_order.status, 'cancelled', p_actor_id, 'admin');

  update public.bookings
  set status = 'cancelled'
  where order_id = v_order.id
    and status in ('held', 'confirmed');

  update public.payments
  set status = 'expired'
  where order_id = v_order.id
    and status = 'pending';

  update public.payments
  set refund_status = 'pending'
  where order_id = v_order.id
    and provider = 'maya'
    and status = 'paid'
    and refund_status = 'not_required';

  if v_order.coupon_id is not null then
    with deleted_redemptions as (
      delete from public.coupon_redemptions
      where order_id = v_order.id
      returning 1
    )
    update public.coupons
    set times_used = greatest(
      times_used - (select count(*) from deleted_redemptions)::integer,
      0
    )
    where id = v_order.coupon_id;
  end if;
end;
$function$;

create or replace function public.request_order_cancellation(
  p_order_id uuid,
  p_customer_id uuid,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order public.orders%rowtype;
  v_role text;
  v_request public.order_cancellation_requests%rowtype;
begin
  select role into v_role from public.users where id = p_customer_id;
  if v_role is distinct from 'customer' then
    raise exception 'FORBIDDEN';
  end if;

  select * into v_order
  from public.orders
  where id = p_order_id and user_id = p_customer_id
  for update;

  if not found then
    raise exception 'ORDER_NOT_FOUND';
  end if;

  if v_order.sales_channel <> 'online' or v_order.status not in ('paid', 'processing', 'ready') then
    raise exception 'INVALID_CANCELLATION_STATE';
  end if;

  if char_length(trim(coalesce(p_reason, ''))) not between 5 and 500 then
    raise exception 'INVALID_REASON';
  end if;

  insert into public.order_cancellation_requests(order_id, customer_id, reason)
  values (p_order_id, p_customer_id, trim(p_reason))
  returning * into v_request;

  return jsonb_build_object(
    'id', v_request.id,
    'order_id', v_request.order_id,
    'status', v_request.status,
    'requested_at', v_request.requested_at
  );
exception
  when unique_violation then
    raise exception 'CANCELLATION_ALREADY_PENDING';
end;
$function$;

create or replace function public.review_order_cancellation_request(
  p_request_id uuid,
  p_actor_id uuid,
  p_action text,
  p_admin_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_role text;
  v_request public.order_cancellation_requests%rowtype;
begin
  select role into v_role from public.users where id = p_actor_id;
  if v_role is distinct from 'admin' then
    raise exception 'FORBIDDEN';
  end if;

  if p_action not in ('approve', 'reject') then
    raise exception 'INVALID_ACTION';
  end if;

  select * into v_request
  from public.order_cancellation_requests
  where id = p_request_id
  for update;

  if not found then
    raise exception 'REQUEST_NOT_FOUND';
  end if;

  if v_request.status <> 'pending' then
    raise exception 'REQUEST_ALREADY_REVIEWED';
  end if;

  if p_action = 'approve' then
    perform public.cancel_order(v_request.order_id, p_actor_id, 'admin');
    update public.order_cancellation_requests
    set status = 'approved',
        reviewed_at = now(),
        reviewed_by = p_actor_id,
        admin_note = nullif(trim(coalesce(p_admin_note, '')), '')
    where id = v_request.id;
  else
    update public.order_cancellation_requests
    set status = 'rejected',
        reviewed_at = now(),
        reviewed_by = p_actor_id,
        admin_note = nullif(trim(coalesce(p_admin_note, '')), '')
    where id = v_request.id;
  end if;

  return jsonb_build_object(
    'id', v_request.id,
    'order_id', v_request.order_id,
    'status', case when p_action = 'approve' then 'approved' else 'rejected' end
  );
end;
$function$;

revoke all on function public.cancel_order(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.request_order_cancellation(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.review_order_cancellation_request(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.cancel_order(uuid, uuid, text) to service_role;
grant execute on function public.request_order_cancellation(uuid, uuid, text) to service_role;
grant execute on function public.review_order_cancellation_request(uuid, uuid, text, text) to service_role;

commit;
