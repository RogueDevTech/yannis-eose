-- Migration 0375: deleting a staff row works again (2026-12-08).
--
-- yannis_capture_history_users runs BEFORE UPDATE OR DELETE on users. Up to 0256 it
-- returned OLD; since 0307 (users.tin, 2026-08-13) it returns NEW. On a DELETE, NEW is NULL, and a
-- BEFORE trigger that returns NULL cancels the delete without an error. So no users
-- row could be deleted: HR's "Delete pending invite" always failed with "User is no
-- longer pending and cannot be deleted." although the invite was still pending.
--
-- Same function as 0374; a DELETE now returns OLD. UPDATE is unchanged.

CREATE OR REPLACE FUNCTION yannis_capture_history_users()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (to_jsonb(OLD) - ARRAY['last_login_at','login_count','last_action_at','updated_at','valid_from','valid_to','modified_by'])
       = (to_jsonb(NEW) - ARRAY['last_login_at','login_count','last_action_at','updated_at','valid_from','valid_to','modified_by'])
  THEN
    RETURN NEW;
  END IF;

  INSERT INTO users_history (
    id, name, email, password_hash, role, role_template_id, scope_global,
    scope_org_wide_head, scope_team_supervisor, status, capacity,
    logistics_location_id, phone, visible_order_statuses, restrict_product_access,
    commission_plan_id, last_action_at, primary_branch_id, app_theme, font_scale,
    payout_bank_name, payout_account_name, payout_account_number, payout_bank_code,
    notification_preferences, login_count, last_login_at, is_team_supervisor,
    user_number, pay_role_id, employment_type, salary_basis, tax_status,
    flat_monthly_amount, reports_to_user_id, crm_linked, onboarding_payroll_status,
    payroll_employee_id, bank_verification_status, tin, annual_rent, date_of_joining,
    exit_date, exit_reason, attendance_affects_pay, attendance_excluded,
    valid_from, valid_to, modified_by, created_at, updated_at
  ) SELECT
    OLD.id, OLD.name, OLD.email, OLD.password_hash, OLD.role, OLD.role_template_id,
    OLD.scope_global, OLD.scope_org_wide_head, OLD.scope_team_supervisor, OLD.status,
    OLD.capacity, OLD.logistics_location_id, OLD.phone, OLD.visible_order_statuses,
    OLD.restrict_product_access, OLD.commission_plan_id, OLD.last_action_at,
    OLD.primary_branch_id, OLD.app_theme, OLD.font_scale, OLD.payout_bank_name,
    OLD.payout_account_name, OLD.payout_account_number, OLD.payout_bank_code,
    OLD.notification_preferences, OLD.login_count, OLD.last_login_at,
    OLD.is_team_supervisor, OLD.user_number, OLD.pay_role_id, OLD.employment_type,
    OLD.salary_basis, OLD.tax_status, OLD.flat_monthly_amount, OLD.reports_to_user_id,
    OLD.crm_linked, OLD.onboarding_payroll_status, OLD.payroll_employee_id,
    OLD.bank_verification_status, OLD.tin, OLD.annual_rent, OLD.date_of_joining,
    OLD.exit_date, OLD.exit_reason, OLD.attendance_affects_pay, OLD.attendance_excluded,
    OLD.valid_from, now(), OLD.modified_by, OLD.created_at, OLD.updated_at;
  -- BEFORE DELETE: NEW is NULL, and returning NULL silently cancels the delete.
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
