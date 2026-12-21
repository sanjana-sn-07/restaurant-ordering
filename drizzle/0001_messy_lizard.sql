ALTER TABLE "orders" ADD COLUMN "autoRejectAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "autoRejectAfterMinutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "pending_order_auto_reject_at" ON "orders" USING btree ("autoRejectAt","restaurantId","id") WHERE "orders"."status" = 'pending' and "orders"."autoRejectAt" is not null;--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_auto_reject_range" CHECK ("settings"."autoRejectAfterMinutes" between 0 and 1440);