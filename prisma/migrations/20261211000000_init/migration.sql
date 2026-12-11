-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "providers" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "webhook_url" TEXT,
    "webhook_secret_enc" TEXT NOT NULL,
    "ack_timeout_minutes" INTEGER NOT NULL DEFAULT 15,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "providers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connections" (
    "id" TEXT NOT NULL,
    "property_id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "property_code" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "horizon_date" DATE,
    "last_message_at" TIMESTAMPTZ(3),
    "connected_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disconnected_at" TIMESTAMPTZ(3),

    CONSTRAINT "connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "external_refs" (
    "id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "internal_id" TEXT NOT NULL,

    CONSTRAINT "external_refs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "partners" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "legal_name" TEXT NOT NULL,
    "tax_id" TEXT NOT NULL,
    "billing_email" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "webhook_url" TEXT,
    "webhook_secret_enc" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "partners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_keys" (
    "id" TEXT NOT NULL,
    "owner_type" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "key_prefix" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "scopes" TEXT[],
    "last_used_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "last_login_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "properties" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "country_code" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "address" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "star_rating" INTEGER,
    "currency" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "description" TEXT,
    "content" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "properties_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room_types" (
    "id" TEXT NOT NULL,
    "property_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "max_adults" INTEGER NOT NULL,
    "max_children" INTEGER NOT NULL,
    "max_occupancy" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "room_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_plans" (
    "id" TEXT NOT NULL,
    "property_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "meal_plan" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "cancellation_policy" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "rate_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_plan_room_types" (
    "rate_plan_id" TEXT NOT NULL,
    "room_type_id" TEXT NOT NULL,

    CONSTRAINT "rate_plan_room_types_pkey" PRIMARY KEY ("rate_plan_id","room_type_id")
);

-- CreateTable
CREATE TABLE "availability" (
    "room_type_id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "count" INTEGER NOT NULL,
    "source_updated_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "availability_pkey" PRIMARY KEY ("room_type_id","date")
);

-- CreateTable
CREATE TABLE "rates" (
    "room_type_id" TEXT NOT NULL,
    "rate_plan_id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "adults" INTEGER NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "source_updated_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rates_pkey" PRIMARY KEY ("room_type_id","rate_plan_id","date","adults")
);

-- CreateTable
CREATE TABLE "restrictions" (
    "room_type_id" TEXT NOT NULL,
    "rate_plan_id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "closed" BOOLEAN NOT NULL DEFAULT false,
    "closed_to_arrival" BOOLEAN NOT NULL DEFAULT false,
    "closed_to_departure" BOOLEAN NOT NULL DEFAULT false,
    "min_stay" INTEGER,
    "max_stay" INTEGER,
    "source_updated_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "restrictions_pkey" PRIMARY KEY ("room_type_id","rate_plan_id","date")
);

-- CreateTable
CREATE TABLE "inbound_messages" (
    "id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'received',
    "payload" JSONB NOT NULL,
    "applied_count" INTEGER NOT NULL DEFAULT 0,
    "skipped_count" INTEGER NOT NULL DEFAULT 0,
    "error" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sent_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "inbound_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bookings" (
    "id" TEXT NOT NULL,
    "partner_id" TEXT NOT NULL,
    "property_id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "room_type_id" TEXT NOT NULL,
    "rate_plan_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "check_in" DATE NOT NULL,
    "check_out" DATE NOT NULL,
    "adults" INTEGER NOT NULL,
    "child_ages" INTEGER[],
    "rooms_count" INTEGER NOT NULL,
    "total_amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "partner_reference" TEXT,
    "hotel_reservation_code" TEXT,
    "special_requests" TEXT,
    "cancellation_policy" JSONB NOT NULL,
    "penalty_amount" DECIMAL(12,2),
    "rejection_reason" TEXT,
    "status_changed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMPTZ(3),
    "cancelled_at" TIMESTAMPTZ(3),

    CONSTRAINT "bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_rooms" (
    "id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "guest_name" TEXT NOT NULL,
    "adults" INTEGER NOT NULL,
    "child_ages" INTEGER[],
    "nightly_prices" JSONB NOT NULL,

    CONSTRAINT "booking_rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_events" (
    "id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "actor" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "booking_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "partner_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "response_status" INTEGER,
    "response_body" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("partner_id","key")
);

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "delivered_at" TIMESTAMPTZ(3),
    "booking_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "certification_runs" (
    "id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'in_progress',
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),
    "created_by" TEXT NOT NULL,

    CONSTRAINT "certification_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "certification_cases" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "case_code" TEXT NOT NULL,
    "result" TEXT NOT NULL DEFAULT 'pending',
    "evidence" TEXT,
    "checked_by" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "certification_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entity_id" TEXT,
    "before" JSONB,
    "after" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "providers_code_key" ON "providers"("code");

-- CreateIndex
CREATE INDEX "connections_property_id_idx" ON "connections"("property_id");

-- CreateIndex
CREATE INDEX "connections_status_last_message_at_idx" ON "connections"("status", "last_message_at");

-- CreateIndex
CREATE UNIQUE INDEX "connections_provider_id_property_code_key" ON "connections"("provider_id", "property_code");

-- CreateIndex
CREATE INDEX "external_refs_internal_id_idx" ON "external_refs"("internal_id");

-- CreateIndex
CREATE UNIQUE INDEX "external_refs_connection_id_entity_type_code_key" ON "external_refs"("connection_id", "entity_type", "code");

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_key_hash_key" ON "api_keys"("key_hash");

-- CreateIndex
CREATE INDEX "api_keys_owner_type_owner_id_idx" ON "api_keys"("owner_type", "owner_id");

-- CreateIndex
CREATE UNIQUE INDEX "staff_users_email_key" ON "staff_users"("email");

-- CreateIndex
CREATE INDEX "properties_status_country_code_idx" ON "properties"("status", "country_code");

-- CreateIndex
CREATE INDEX "properties_updated_at_idx" ON "properties"("updated_at");

-- CreateIndex
CREATE INDEX "room_types_property_id_idx" ON "room_types"("property_id");

-- CreateIndex
CREATE INDEX "rate_plans_property_id_idx" ON "rate_plans"("property_id");

-- CreateIndex
CREATE INDEX "rate_plan_room_types_room_type_id_idx" ON "rate_plan_room_types"("room_type_id");

-- CreateIndex
CREATE INDEX "rates_search_idx" ON "rates"("room_type_id", "adults", "date");

-- CreateIndex
CREATE INDEX "rates_rate_plan_id_idx" ON "rates"("rate_plan_id");

-- CreateIndex
CREATE INDEX "restrictions_search_idx" ON "restrictions"("room_type_id", "date");

-- CreateIndex
CREATE INDEX "restrictions_rate_plan_id_idx" ON "restrictions"("rate_plan_id");

-- CreateIndex
CREATE INDEX "inbound_messages_status_received_at_idx" ON "inbound_messages"("status", "received_at");

-- CreateIndex
CREATE INDEX "inbound_messages_connection_id_received_at_idx" ON "inbound_messages"("connection_id", "received_at");

-- CreateIndex
CREATE UNIQUE INDEX "inbound_messages_provider_id_message_id_key" ON "inbound_messages"("provider_id", "message_id");

-- CreateIndex
CREATE INDEX "bookings_partner_id_created_at_idx" ON "bookings"("partner_id", "created_at");

-- CreateIndex
CREATE INDEX "bookings_connection_id_status_idx" ON "bookings"("connection_id", "status");

-- CreateIndex
CREATE INDEX "bookings_status_status_changed_at_idx" ON "bookings"("status", "status_changed_at");

-- CreateIndex
CREATE INDEX "bookings_property_id_idx" ON "bookings"("property_id");

-- CreateIndex
CREATE INDEX "bookings_created_at_idx" ON "bookings"("created_at");

-- CreateIndex
CREATE INDEX "booking_rooms_booking_id_idx" ON "booking_rooms"("booking_id");

-- CreateIndex
CREATE INDEX "booking_events_booking_id_created_at_idx" ON "booking_events"("booking_id", "created_at");

-- CreateIndex
CREATE INDEX "idempotency_keys_created_at_idx" ON "idempotency_keys"("created_at");

-- CreateIndex
CREATE INDEX "webhook_deliveries_status_next_attempt_at_idx" ON "webhook_deliveries"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "webhook_deliveries_booking_id_idx" ON "webhook_deliveries"("booking_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_target_type_target_id_idx" ON "webhook_deliveries"("target_type", "target_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_created_at_idx" ON "webhook_deliveries"("created_at");

-- CreateIndex
CREATE INDEX "certification_runs_provider_id_started_at_idx" ON "certification_runs"("provider_id", "started_at");

-- CreateIndex
CREATE INDEX "certification_runs_started_at_idx" ON "certification_runs"("started_at");

-- CreateIndex
CREATE UNIQUE INDEX "certification_cases_run_id_case_code_key" ON "certification_cases"("run_id", "case_code");

-- CreateIndex
CREATE INDEX "audit_logs_entity_entity_id_idx" ON "audit_logs"("entity", "entity_id");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at");

-- AddForeignKey
ALTER TABLE "connections" ADD CONSTRAINT "connections_property_id_fkey" FOREIGN KEY ("property_id") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connections" ADD CONSTRAINT "connections_provider_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "external_refs" ADD CONSTRAINT "external_refs_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_types" ADD CONSTRAINT "room_types_property_id_fkey" FOREIGN KEY ("property_id") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_plans" ADD CONSTRAINT "rate_plans_property_id_fkey" FOREIGN KEY ("property_id") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_plan_room_types" ADD CONSTRAINT "rate_plan_room_types_rate_plan_id_fkey" FOREIGN KEY ("rate_plan_id") REFERENCES "rate_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_plan_room_types" ADD CONSTRAINT "rate_plan_room_types_room_type_id_fkey" FOREIGN KEY ("room_type_id") REFERENCES "room_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_rooms" ADD CONSTRAINT "booking_rooms_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_events" ADD CONSTRAINT "booking_events_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "certification_cases" ADD CONSTRAINT "certification_cases_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "certification_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Hand-written constraints that Prisma's schema language cannot express.
-- ---------------------------------------------------------------------------

-- D12: one hotel has at most one active connection (one CM) at a time.
CREATE UNIQUE INDEX "connections_one_active_per_property" ON "connections" ("property_id") WHERE "status" = 'active';

ALTER TABLE "providers" ADD CONSTRAINT "providers_status_check" CHECK ("status" IN ('active', 'suspended'));
ALTER TABLE "partners" ADD CONSTRAINT "partners_status_check" CHECK ("status" IN ('active', 'suspended'));
ALTER TABLE "connections" ADD CONSTRAINT "connections_status_check" CHECK ("status" IN ('active', 'disconnected'));
ALTER TABLE "external_refs" ADD CONSTRAINT "external_refs_entity_type_check" CHECK ("entity_type" IN ('room_type', 'rate_plan'));
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_owner_type_check" CHECK ("owner_type" IN ('provider', 'partner'));
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_environment_check" CHECK ("environment" IN ('test', 'live'));
ALTER TABLE "staff_users" ADD CONSTRAINT "staff_users_role_check" CHECK ("role" IN ('admin', 'support'));
ALTER TABLE "properties" ADD CONSTRAINT "properties_status_check" CHECK ("status" IN ('pending', 'active', 'suspended'));
ALTER TABLE "room_types" ADD CONSTRAINT "room_types_status_check" CHECK ("status" IN ('active', 'inactive'));
ALTER TABLE "rate_plans" ADD CONSTRAINT "rate_plans_status_check" CHECK ("status" IN ('active', 'inactive'));
ALTER TABLE "rate_plans" ADD CONSTRAINT "rate_plans_meal_plan_check" CHECK ("meal_plan" IN ('RO', 'BB', 'HB', 'FB', 'AI'));
ALTER TABLE "availability" ADD CONSTRAINT "availability_count_check" CHECK ("count" >= 0);
ALTER TABLE "rates" ADD CONSTRAINT "rates_amount_check" CHECK ("amount" >= 0);
ALTER TABLE "rates" ADD CONSTRAINT "rates_adults_check" CHECK ("adults" >= 1);
ALTER TABLE "inbound_messages" ADD CONSTRAINT "inbound_messages_status_check" CHECK ("status" IN ('received', 'processing', 'processed', 'failed'));
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_status_check" CHECK ("status" IN ('pending', 'confirmed', 'rejected', 'cancel_pending', 'cancelled'));
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_dates_check" CHECK ("check_out" > "check_in");
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_total_check" CHECK ("total_amount" >= 0);
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_status_check" CHECK ("status" IN ('pending', 'delivered', 'failed'));
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_target_type_check" CHECK ("target_type" IN ('provider', 'partner'));
ALTER TABLE "certification_runs" ADD CONSTRAINT "certification_runs_status_check" CHECK ("status" IN ('in_progress', 'passed', 'failed'));
ALTER TABLE "certification_cases" ADD CONSTRAINT "certification_cases_result_check" CHECK ("result" IN ('pending', 'pass', 'fail'));
