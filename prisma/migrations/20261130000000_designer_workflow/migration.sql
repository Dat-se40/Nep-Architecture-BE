BEGIN;

-- AlterTable
ALTER TABLE "nep"."creators" ADD COLUMN     "auth_user_id" UUID,
ADD COLUMN     "avatar_id" BIGINT,
ADD COLUMN     "bio" VARCHAR(1000) NOT NULL DEFAULT '',
ADD COLUMN     "contact_email" TEXT,
ADD COLUMN     "portfolio_url" TEXT,
ADD COLUMN     "show_email" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "socials" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "website_url" TEXT;

-- CreateTable
CREATE TABLE "nep"."designer_applications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "auth_user_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "data" JSONB NOT NULL,
    "creator_id" TEXT,
    "reviewer_id" UUID,
    "review_reason" VARCHAR(2000),
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "designer_applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nep"."designer_projects" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "creator_id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "version" INTEGER NOT NULL DEFAULT 1,
    "last_published_version" INTEGER,
    "public_project_slug" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "designer_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nep"."publish_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reviewer_id" UUID,
    "review_reason" VARCHAR(2000),
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_at" TIMESTAMPTZ(6),

    CONSTRAINT "publish_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nep"."designer_project_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "designer_project_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nep"."designer_assets" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "auth_user_id" UUID NOT NULL,
    "bucket" TEXT NOT NULL,
    "object_key" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "bytes" BIGINT NOT NULL,
    "alt" VARCHAR(300) NOT NULL DEFAULT '',
    "credit" VARCHAR(500) NOT NULL DEFAULT '',
    "public_image_id" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "designer_assets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "designer_applications_status_submitted_at_idx" ON "nep"."designer_applications"("status", "submitted_at");

-- CreateIndex
CREATE INDEX "designer_applications_auth_user_id_submitted_at_idx" ON "nep"."designer_applications"("auth_user_id", "submitted_at");

-- CreateIndex
CREATE UNIQUE INDEX "designer_projects_slug_key" ON "nep"."designer_projects"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "designer_projects_public_project_slug_key" ON "nep"."designer_projects"("public_project_slug");

-- CreateIndex
CREATE INDEX "designer_projects_creator_id_updated_at_idx" ON "nep"."designer_projects"("creator_id", "updated_at");

-- CreateIndex
CREATE INDEX "publish_requests_status_submitted_at_idx" ON "nep"."publish_requests"("status", "submitted_at");

-- CreateIndex
CREATE INDEX "publish_requests_project_id_submitted_at_idx" ON "nep"."publish_requests"("project_id", "submitted_at");

-- CreateIndex
CREATE INDEX "designer_project_events_project_id_created_at_idx" ON "nep"."designer_project_events"("project_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "designer_assets_public_image_id_key" ON "nep"."designer_assets"("public_image_id");

-- CreateIndex
CREATE INDEX "designer_assets_auth_user_id_created_at_idx" ON "nep"."designer_assets"("auth_user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "designer_assets_bucket_object_key_key" ON "nep"."designer_assets"("bucket", "object_key");

-- CreateIndex
CREATE UNIQUE INDEX "creators_auth_user_id_key" ON "nep"."creators"("auth_user_id");

-- AddForeignKey
ALTER TABLE "nep"."creators" ADD CONSTRAINT "creators_avatar_id_fkey" FOREIGN KEY ("avatar_id") REFERENCES "nep"."images"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nep"."designer_applications" ADD CONSTRAINT "designer_applications_creator_id_fkey" FOREIGN KEY ("creator_id") REFERENCES "nep"."creators"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nep"."designer_projects" ADD CONSTRAINT "designer_projects_creator_id_fkey" FOREIGN KEY ("creator_id") REFERENCES "nep"."creators"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nep"."designer_projects" ADD CONSTRAINT "designer_projects_public_project_slug_fkey" FOREIGN KEY ("public_project_slug") REFERENCES "nep"."projects"("slug") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nep"."publish_requests" ADD CONSTRAINT "publish_requests_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "nep"."designer_projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nep"."designer_project_events" ADD CONSTRAINT "designer_project_events_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "nep"."designer_projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nep"."designer_assets" ADD CONSTRAINT "designer_assets_public_image_id_fkey" FOREIGN KEY ("public_image_id") REFERENCES "nep"."images"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Existing roles and Creator records are preserved. No legacy role grants are trusted.
ALTER TABLE nep.profiles DROP CONSTRAINT profiles_role_check;
ALTER TABLE nep.profiles ADD CONSTRAINT profiles_role_check CHECK (role IN ('member', 'editor', 'admin', 'designer'));
ALTER TABLE nep.creators ADD CONSTRAINT creators_auth_user_id_fkey FOREIGN KEY (auth_user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
ALTER TABLE nep.designer_applications
  ADD CONSTRAINT designer_applications_auth_user_id_fkey FOREIGN KEY (auth_user_id) REFERENCES auth.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT designer_applications_reviewer_id_fkey FOREIGN KEY (reviewer_id) REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD CONSTRAINT designer_applications_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
  ADD CONSTRAINT designer_applications_data_check CHECK (jsonb_typeof(data) = 'object'),
  ADD CONSTRAINT designer_applications_decision_check CHECK (
    (status = 'pending' AND reviewed_at IS NULL AND creator_id IS NULL) OR
    (status = 'approved' AND reviewed_at IS NOT NULL AND creator_id IS NOT NULL) OR
    (status = 'rejected' AND reviewed_at IS NOT NULL AND creator_id IS NULL AND review_reason IS NOT NULL AND length(trim(review_reason)) > 0)
  );
CREATE UNIQUE INDEX designer_applications_active_user ON nep.designer_applications(auth_user_id) WHERE status IN ('pending', 'approved');
ALTER TABLE nep.designer_projects
  ADD CONSTRAINT designer_projects_status_check CHECK (status IN ('draft', 'pending', 'published', 'rejected', 'unpublished', 'archived')),
  ADD CONSTRAINT designer_projects_version_check CHECK (version > 0 AND (last_published_version IS NULL OR last_published_version BETWEEN 1 AND version)),
  ADD CONSTRAINT designer_projects_data_check CHECK (jsonb_typeof(data) = 'object');
ALTER TABLE nep.publish_requests
  ADD CONSTRAINT publish_requests_reviewer_id_fkey FOREIGN KEY (reviewer_id) REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD CONSTRAINT publish_requests_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  ADD CONSTRAINT publish_requests_version_check CHECK (version > 0),
  ADD CONSTRAINT publish_requests_snapshot_check CHECK (jsonb_typeof(snapshot) = 'object'),
  ADD CONSTRAINT publish_requests_decision_check CHECK (
    (status = 'pending' AND reviewed_at IS NULL) OR
    (status IN ('approved', 'cancelled') AND reviewed_at IS NOT NULL) OR
    (status = 'rejected' AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL AND length(trim(review_reason)) > 0)
  );
CREATE UNIQUE INDEX publish_requests_active_project ON nep.publish_requests(project_id) WHERE status = 'pending';
ALTER TABLE nep.designer_assets
  ADD CONSTRAINT designer_assets_auth_user_id_fkey FOREIGN KEY (auth_user_id) REFERENCES auth.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT designer_assets_bytes_check CHECK (bytes > 0);
ALTER TABLE nep.designer_project_events ADD CONSTRAINT designer_project_events_action_check
  CHECK (action IN ('created', 'updated', 'submitted', 'approved', 'rejected', 'unpublished', 'archived'));

-- Business tables remain accessible only through the backend. Match existing
-- runtime grants when the deployment uses the documented nep_api role.
REVOKE ALL ON nep.designer_applications, nep.designer_projects, nep.publish_requests, nep.designer_assets, nep.designer_project_events FROM PUBLIC, anon, authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nep_api') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON nep.designer_applications, nep.designer_projects, nep.publish_requests, nep.designer_assets, nep.designer_project_events TO nep_api;
  END IF;
END $$;
COMMIT;
