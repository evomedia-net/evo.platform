-- Local workspaces are keyed on the PLATFORM's workspace id, not the slug.
--
-- A slug names a workspace only for as long as that workspace exists. The
-- platform frees it when a workspace is purged, and a later signup may choose
-- it again. Provisioning matched the local row on the slug alone, so the new
-- workspace's first sign-in would have been bound to the row, and the data,
-- the old one left behind.
--
-- Nullable: standalone workspaces have no platform id, and rows made before
-- this column are stamped on their workspace's next sign-in. Unique, because
-- one platform workspace is exactly one local workspace.
ALTER TABLE "Tenant" ADD COLUMN "platformTenantId" TEXT;

CREATE UNIQUE INDEX "Tenant_platformTenantId_key" ON "Tenant"("platformTenantId");
