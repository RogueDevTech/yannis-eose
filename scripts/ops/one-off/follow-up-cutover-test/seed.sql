-- Fixtures for migration 0372 (follow-up orders into all_orders). One row per
-- case found on prod 2026-12-07. Run on a DB at 0371 (before 0372). Fixed ids
-- so verify.sql can check each case by name. All customer data is fake.
--
--   U1 unpaired CS_ENGAGED, 2 items, source order S1, events incl. CS_COMMENT
--      naming a deleted branch
--   U2 unpaired DELETED (no deleted_at, as follow-up deletions leave it)
--   P3 pair: copy in a remittance + retracked; FU REMITTED, copy CONFIRMED -> copy wins
--   P4 pair: no money, no retrack; FU CS_ASSIGNED 45000 x3 (reassignment), copy DELIVERED 15000 x1 -> copy wins anyway
--   P5 pair: identical, but the copy lacks the source-order link the FU row has -> filled
--   B6 DELIVERED, graduation skipped as a duplicate: graduated_order_id = funnel order S2
--   R7 DELETED, same id + number as cart order K7 (in all_orders), its item and
--      event ids also exist in the orders tables -> new id, number, item/event ids
--   U8 unpaired, duplicate_of_id = P5's follow-up id -> P5's copy
--   A1 cart_abandonments.duplicate_of_follow_up_order_id = P3 -> P3's copy
--   S1 / S2 funnel orders, untouched

SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', false);
INSERT INTO users (id, name, email, password_hash, role, status, crm_linked, attendance_excluded)
VALUES ('00000000-0000-0000-0000-000000000002', 'System', 'system@actor.yannis.invalid', '!no-login', 'TPL_RIDER', 'ARCHIVED', false, true)
ON CONFLICT DO NOTHING;

INSERT INTO branch_groups (id, name) VALUES ('0193f000-0000-7000-8000-00000000a001', 'FU cut group') ON CONFLICT DO NOTHING;
INSERT INTO branches (id, name, code, group_id) VALUES ('0193f000-0000-7000-8000-00000000b001', 'FU cut branch', 'FUCT', '0193f000-0000-7000-8000-00000000a001') ON CONFLICT DO NOTHING;
INSERT INTO users (id, name, email, password_hash, role) VALUES ('0193f000-0000-7000-8000-00000000c001', 'FU MB', 'fu-mb@test.invalid', 'x', 'MEDIA_BUYER') ON CONFLICT DO NOTHING;
INSERT INTO users (id, name, email, password_hash, role) VALUES ('0193f000-0000-7000-8000-00000000c002', 'FU CS', 'fu-cs@test.invalid', 'x', 'CS_CLOSER') ON CONFLICT DO NOTHING;
INSERT INTO products (id, name, base_sale_price, group_id) VALUES ('0193f000-0000-7000-8000-00000000d001', 'FU product', 10000, '0193f000-0000-7000-8000-00000000a001') ON CONFLICT DO NOTHING;
INSERT INTO campaigns (id, name, media_buyer_id) VALUES ('0193f000-0000-7000-8000-00000000e001', 'FU campaign', '0193f000-0000-7000-8000-00000000c001') ON CONFLICT DO NOTHING;
INSERT INTO logistics_providers (id, name) VALUES ('0193f000-0000-7000-8000-00000000f001', 'FU 3PL') ON CONFLICT DO NOTHING;
INSERT INTO logistics_locations (id, provider_id, name, address) VALUES ('0193f000-0000-7000-8000-00000000f002', '0193f000-0000-7000-8000-00000000f001', 'FU hub', 'Lagos') ON CONFLICT DO NOTHING;
INSERT INTO cart_abandonments (id, campaign_id, customer_name, customer_phone_hash)
VALUES ('0193f000-0000-7000-8000-0000000aa001', '0193f000-0000-7000-8000-00000000e001', 'FU cart', 'fu-hash-a1'),
       ('0193f000-0000-7000-8000-0000000aa007', '0193f000-0000-7000-8000-00000000e001', 'FU cart 7', 'fu-hash-7');

-- Funnel source orders
INSERT INTO orders (id, status, customer_name, customer_phone_hash, total_amount, branch_id, servicing_branch_id, order_source, currency_code, frozen_for_follow_up, created_at)
VALUES ('0193f000-0000-7000-8000-0000000005a1', 'CS_ENGAGED', 'S1', 'fu-hash-1', 20000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'edge-form', 'NGN', true, '2026-10-01 10:00+00'),
       ('0193f000-0000-7000-8000-0000000005a2', 'DELIVERED', 'S2', 'fu-hash-6', 15000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'edge-form', 'NGN', false, '2026-11-20 10:00+00');
INSERT INTO order_items (id, order_id, product_id, quantity, unit_price) VALUES
 ('0193f000-0000-7000-8000-0000000005b1', '0193f000-0000-7000-8000-0000000005a1', '0193f000-0000-7000-8000-00000000d001', 1, 20000),
 ('0193f000-0000-7000-8000-0000000005b2', '0193f000-0000-7000-8000-0000000005a2', '0193f000-0000-7000-8000-00000000d001', 1, 15000);

-- Cart order K7 (already in all_orders since 0371), item and event
INSERT INTO cart_orders (id, order_number, source_cart_id, customer_name, customer_phone_hash, total_amount, branch_id, servicing_branch_id, order_source, status, deleted_at)
VALUES ('0193f000-0000-7000-8000-000000000f07', 990000007, '0193f000-0000-7000-8000-0000000aa007', 'K7', 'fu-hash-7', 10000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'online', 'DELETED', '2026-06-12 10:00+00');
INSERT INTO cart_order_items (id, cart_order_id, product_id, quantity, unit_price)
VALUES ('0193f000-0000-7000-8000-0000000f0701', '0193f000-0000-7000-8000-000000000f07', '0193f000-0000-7000-8000-00000000d001', 1, 10000);
INSERT INTO cart_order_timeline_events (id, cart_order_id, event_type, description, created_at)
VALUES ('0193f000-0000-7000-8000-0000000fe701', '0193f000-0000-7000-8000-000000000f07', 'ORDER_RECEIVED', 'received', '2026-06-11 10:00+00');

-- Follow-up orders. ids ...f0N, copies ...fcN
INSERT INTO follow_up_orders (id, order_number, source_order_id, campaign_id, media_buyer_id, assigned_cs_id, status, customer_name, customer_phone_hash, total_amount, branch_id, servicing_branch_id, order_source, created_at, deleted_at, delivered_at, duplicate_of_id, currency_code, cart_id)
VALUES
 ('0193f000-0000-7000-8000-000000000f01', 990000101, '0193f000-0000-7000-8000-0000000005a1', '0193f000-0000-7000-8000-00000000e001', '0193f000-0000-7000-8000-00000000c001', '0193f000-0000-7000-8000-00000000c002', 'CS_ENGAGED', 'U1', 'fu-hash-1', 20000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up', '2026-11-01 10:00+00', NULL, NULL, NULL, 'NGN', NULL),
 ('0193f000-0000-7000-8000-000000000f02', 990000102, NULL, NULL, NULL, NULL, 'DELETED', 'U2', 'fu-hash-2', 10000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'online', '2026-11-02 10:00+00', NULL, NULL, NULL, 'NGN', '0193f000-0000-7000-8000-0000000aa001'),
 ('0193f000-0000-7000-8000-000000000f03', 990000103, NULL, '0193f000-0000-7000-8000-00000000e001', '0193f000-0000-7000-8000-00000000c001', '0193f000-0000-7000-8000-00000000c002', 'REMITTED', 'P3', 'fu-hash-3', 30000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up', '2026-11-05 10:00+00', NULL, '2026-11-06 10:00+00', NULL, 'NGN', NULL),
 ('0193f000-0000-7000-8000-000000000f04', 990000104, NULL, '0193f000-0000-7000-8000-00000000e001', '0193f000-0000-7000-8000-00000000c001', '0193f000-0000-7000-8000-00000000c002', 'CS_ASSIGNED', 'P4', 'fu-hash-4', 45000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up', '2026-11-07 10:00+00', NULL, '2026-11-08 10:00+00', NULL, 'NGN', NULL),
 ('0193f000-0000-7000-8000-000000000f05', 990000105, '0193f000-0000-7000-8000-0000000005a2', '0193f000-0000-7000-8000-00000000e001', '0193f000-0000-7000-8000-00000000c001', '0193f000-0000-7000-8000-00000000c002', 'DELIVERED', 'P5', 'fu-hash-5', 15000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up', '2026-11-09 10:00+00', NULL, '2026-11-10 10:00+00', NULL, 'NGN', NULL),
 ('0193f000-0000-7000-8000-000000000f06', 990000106, NULL, '0193f000-0000-7000-8000-00000000e001', '0193f000-0000-7000-8000-00000000c001', '0193f000-0000-7000-8000-00000000c002', 'DELIVERED', 'B6', 'fu-hash-6', 15000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up', '2026-11-21 10:00+00', NULL, '2026-11-22 10:00+00', NULL, 'NGN', NULL),
 ('0193f000-0000-7000-8000-000000000f07', 990000007, NULL, NULL, NULL, NULL, 'DELETED', 'R7', 'fu-hash-7', 10000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'online', '2026-06-11 10:00+00', NULL, NULL, NULL, 'NGN', '0193f000-0000-7000-8000-0000000aa007'),
 ('0193f000-0000-7000-8000-000000000f08', 990000108, NULL, NULL, NULL, NULL, 'UNPROCESSED', 'U8', 'fu-hash-5', 15000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up', '2026-11-14 10:00+00', NULL, NULL, '0193f000-0000-7000-8000-000000000f05', 'NGN', NULL);

-- Copies (graduations) for P3..P5
INSERT INTO orders (id, campaign_id, media_buyer_id, assigned_cs_id, status, customer_name, customer_phone_hash, total_amount, branch_id, servicing_branch_id, order_source, created_at, delivered_at, source_follow_up_order_id, is_follow_up, is_delivered_follow_up, logistics_location_id, currency_code)
VALUES
 ('0193f000-0000-7000-8000-000000000fc3', '0193f000-0000-7000-8000-00000000e001', '0193f000-0000-7000-8000-00000000c001', '0193f000-0000-7000-8000-00000000c002', 'CONFIRMED', 'P3', 'fu-hash-3', 28000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'graduated_follow_up', '2026-11-05 10:00+00', '2026-11-06 10:00+00', '0193f000-0000-7000-8000-000000000f03', true, true, '0193f000-0000-7000-8000-00000000f002', 'NGN'),
 ('0193f000-0000-7000-8000-000000000fc4', '0193f000-0000-7000-8000-00000000e001', '0193f000-0000-7000-8000-00000000c001', NULL, 'DELIVERED', 'P4', 'fu-hash-4', 15000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'graduated_follow_up', '2026-11-07 10:00+00', '2026-11-08 10:00+00', '0193f000-0000-7000-8000-000000000f04', true, false, NULL, 'NGN'),
 ('0193f000-0000-7000-8000-000000000fc5', '0193f000-0000-7000-8000-00000000e001', '0193f000-0000-7000-8000-00000000c001', '0193f000-0000-7000-8000-00000000c002', 'DELIVERED', 'P5', 'fu-hash-5', 15000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'graduated_follow_up', '2026-11-09 10:00+00', '2026-11-10 10:00+00', '0193f000-0000-7000-8000-000000000f05', true, true, NULL, 'NGN');

UPDATE follow_up_orders SET graduated_order_id = ('0193f000-0000-7000-8000-000000000fc' || right(id::text, 1))::uuid
WHERE id IN ('0193f000-0000-7000-8000-000000000f03', '0193f000-0000-7000-8000-000000000f04', '0193f000-0000-7000-8000-000000000f05');
UPDATE follow_up_orders SET graduated_order_id = '0193f000-0000-7000-8000-0000000005a2' WHERE id = '0193f000-0000-7000-8000-000000000f06';

-- Items (R7's item id is also K7's cart item id)
INSERT INTO follow_up_order_items (id, follow_up_order_id, product_id, quantity, unit_price) VALUES
 ('0193f000-0000-7000-8000-0000000f0101', '0193f000-0000-7000-8000-000000000f01', '0193f000-0000-7000-8000-00000000d001', 1, 10000),
 ('0193f000-0000-7000-8000-0000000f0102', '0193f000-0000-7000-8000-000000000f01', '0193f000-0000-7000-8000-00000000d001', 1, 10000),
 ('0193f000-0000-7000-8000-0000000f0201', '0193f000-0000-7000-8000-000000000f02', '0193f000-0000-7000-8000-00000000d001', 1, 10000),
 ('0193f000-0000-7000-8000-0000000f0301', '0193f000-0000-7000-8000-000000000f03', '0193f000-0000-7000-8000-00000000d001', 2, 15000),
 ('0193f000-0000-7000-8000-0000000f0401', '0193f000-0000-7000-8000-000000000f04', '0193f000-0000-7000-8000-00000000d001', 3, 15000),
 ('0193f000-0000-7000-8000-0000000f0501', '0193f000-0000-7000-8000-000000000f05', '0193f000-0000-7000-8000-00000000d001', 1, 15000),
 ('0193f000-0000-7000-8000-0000000f0601', '0193f000-0000-7000-8000-000000000f06', '0193f000-0000-7000-8000-00000000d001', 1, 15000),
 ('0193f000-0000-7000-8000-0000000f0701', '0193f000-0000-7000-8000-000000000f07', '0193f000-0000-7000-8000-00000000d001', 1, 10000),
 ('0193f000-0000-7000-8000-0000000f0801', '0193f000-0000-7000-8000-000000000f08', '0193f000-0000-7000-8000-00000000d001', 1, 15000);
INSERT INTO order_items (id, order_id, product_id, quantity, unit_price) VALUES
 ('0193f000-0000-7000-8000-0000000fc301', '0193f000-0000-7000-8000-000000000fc3', '0193f000-0000-7000-8000-00000000d001', 2, 14000),
 ('0193f000-0000-7000-8000-0000000fc401', '0193f000-0000-7000-8000-000000000fc4', '0193f000-0000-7000-8000-00000000d001', 1, 15000),
 ('0193f000-0000-7000-8000-0000000fc501', '0193f000-0000-7000-8000-000000000fc5', '0193f000-0000-7000-8000-00000000d001', 1, 15000);

-- Events. U1: CS_COMMENT naming a deleted branch. P3: copy carries the copied
-- event + a retrack; FU has the copied one + a later one. R7: event id clashes.
INSERT INTO follow_up_order_timeline_events (id, follow_up_order_id, event_type, description, created_at, branch_id) VALUES
 ('0193f000-0000-7000-8000-0000000fe101', '0193f000-0000-7000-8000-000000000f01', 'ORDER_RECEIVED', 'pulled into follow-up', '2026-11-01 10:00+00', NULL),
 ('0193f000-0000-7000-8000-0000000fe102', '0193f000-0000-7000-8000-000000000f01', 'CS_COMMENT', 'customer travelling', '2026-11-01 11:00+00', '0193f000-0000-7000-8000-0000000dead1'),
 ('0193f000-0000-7000-8000-0000000fe301', '0193f000-0000-7000-8000-000000000f03', 'ORDER_RECEIVED', 'pulled into follow-up', '2026-11-05 10:00+00', NULL),
 ('0193f000-0000-7000-8000-0000000fe302', '0193f000-0000-7000-8000-000000000f03', 'ORDER_ARCHIVED', 'remitted on follow-up page', '2026-11-20 10:00+00', NULL),
 ('0193f000-0000-7000-8000-0000000fe701', '0193f000-0000-7000-8000-000000000f07', 'ORDER_RECEIVED', 'received', '2026-06-11 10:00+00', NULL);
INSERT INTO order_timeline_events (id, order_id, event_type, description, created_at) VALUES
 ('0193f000-0000-7000-8000-0000000fec31', '0193f000-0000-7000-8000-000000000fc3', 'ORDER_RECEIVED', 'pulled into follow-up', '2026-11-05 10:00+00'),
 ('0193f000-0000-7000-8000-0000000fec32', '0193f000-0000-7000-8000-000000000fc3', 'ORDER_RETRACKED', 'finance retrack', '2026-11-15 10:00+00');

-- P3 copy is in a remittance; P5 copy has a stock movement (copy wins, identical anyway).
INSERT INTO delivery_remittances (id, logistics_location_id, sent_by, status)
VALUES ('0193f000-0000-7000-8000-00000000a7f1', '0193f000-0000-7000-8000-00000000f002', '0193f000-0000-7000-8000-00000000c002', 'RECEIVED');
INSERT INTO delivery_remittance_orders (id, delivery_remittance_id, order_id)
VALUES ('0193f000-0000-7000-8000-00000000a7f2', '0193f000-0000-7000-8000-00000000a7f1', '0193f000-0000-7000-8000-000000000fc3');

-- A1: an abandoned cart flagged as duplicate of paired P3; an invoice on R7.
UPDATE cart_abandonments SET duplicate_of_follow_up_order_id = '0193f000-0000-7000-8000-000000000f03'
WHERE id = '0193f000-0000-7000-8000-0000000aa001';
INSERT INTO invoices (id, order_id, line_items, total_amount, status)
VALUES ('0193f000-0000-7000-8000-00000000a7f3', '0193f000-0000-7000-8000-000000000f07', '[]'::jsonb, 10000, 'DRAFT');
