-- Run once as a database owner on a separately provisioned staging instance.
begin;

do $$
begin
  if current_database() <> 'kapchi_staging' then
    raise exception 'Checkout evidence access may only be installed in kapchi_staging';
  end if;
end
$$;

create role kapchi_staging_evidence nologin;
create schema checkout_evidence;
revoke all on schema checkout_evidence from public;

create view checkout_evidence.orders as
select
  o.id as order_id,
  o.public_order_number,
  o.payment_status,
  o.paid_at,
  o.total_cents,
  o.currency,
  (select count(*) from public.order_events e
   where e.order_id = o.id and e.event_type = 'stripe.payment_succeeded') as payment_events,
  (select count(*) from public.transactional_notification_intents i
   where i.order_id = o.id and i.kind = 'order.confirmed') as confirmation_intents,
  stock.fabric_units_ordered,
  stock.consumption_events,
  stock.units_deducted
from public.orders o
cross join lateral (
  select
    coalesce(sum(oi.quantity) filter (where oi.fabric_id is not null), 0) as fabric_units_ordered,
    coalesce(sum(events.consumption_events), 0) as consumption_events,
    coalesce(sum(events.units_deducted), 0) as units_deducted
  from public.order_items oi
  cross join lateral (
    select count(*) as consumption_events, -sum(e.delta_on_hand) as units_deducted
    from public.fabric_inventory_events e
    where e.order_item_id = oi.id and e.event_type = 'payment_consumed'
  ) events
  where oi.order_id = o.id
) stock;

create view checkout_evidence.stripe_deliveries as
select stripe_event_id, event_type, processing_status, attempt_count,
       received_at, processed_at, payload is null as raw_payload_absent
from public.stripe_webhook_events
where livemode is false
  and event_type in ('checkout.session.completed', 'payment_intent.succeeded');

revoke all on checkout_evidence.orders, checkout_evidence.stripe_deliveries from public;
grant usage on schema checkout_evidence to kapchi_staging_evidence;
grant select on checkout_evidence.orders, checkout_evidence.stripe_deliveries to kapchi_staging_evidence;

commit;
