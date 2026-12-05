-- Seed initial Super Admin and default Tenant for RealSalePro
INSERT INTO tenants (id, name, slug, settings, subscription_status, plan_tier, is_active)
VALUES (
    'a0000000-0000-0000-0000-000000000001',
    'SalesPro Core',
    'default-tenant',
    '{"features": {"crm": true, "inventory": true, "reports": true, "site_visits": true, "incentives": true}}'::jsonb,
    'active',
    'enterprise',
    true
)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO tenant_roles (id, tenant_id, name, description, permissions, is_system)
VALUES (
    'b0000000-0000-0000-0000-000000000001',
    'a0000000-0000-0000-0000-000000000001',
    'admin',
    'Full Administrator Access',
    '["all"]'::jsonb,
    true
)
ON CONFLICT DO NOTHING;

-- The platform admin is NOT seeded here: a hardcoded password in a seed file is a public backdoor,
-- and re-running this file used to reset the admin's password on every migrate.
-- Create the first platform admin once with:
--   PLATFORM_ADMIN_EMAIL=... PLATFORM_ADMIN_PASSWORD=... npm run create-platform-admin
